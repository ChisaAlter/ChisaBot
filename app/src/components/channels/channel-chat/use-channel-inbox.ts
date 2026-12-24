import type { Message } from "@ag-ui/core";
import type { QueryClient } from "@tanstack/react-query";
import type * as React from "react";
import { useCallback, useEffect, useState } from "react";
import { toMessageContent } from "@/components/channels/attachment-parts";
import type {
  CommandOption,
  ComposerDraft,
} from "@/components/channels/composer";
import { toast } from "@/components/ui/toast";
import { useWindowEvent } from "@/hooks";
import type { BotCoreAdmissionHandle } from "@/lib/agent-core/core-admission";
import type { Attachment } from "@/lib/chat/attachment-state";
import { type BusySendMode, getBusySendMode } from "@/lib/chat/busy-send-mode";
import {
  composerTargetPath,
  currentChatTargetPath,
} from "@/lib/chat/quote-event";
import type { ConversationSession } from "@/lib/chat/session-client";
import { conversationClient } from "@/lib/chat/session-client";
import { tryClient } from "@/lib/client";
import {
  raceSendWatchdog,
  reportBudgetEvent,
  SEND_REPLY_WATCHDOG_MS,
} from "@/lib/conversations/connection-drop";
import { afterMs } from "@/lib/conversations/join-thread";
import { unfinishedTurnReason } from "@/lib/conversations/stopped-turn";
import {
  BUSY_SEND_AWAIT_ACTIVE_MS,
  type QueuedMessage as InboxQueuedMessage,
  type InboxTriagePayload,
  inboxPausedFor,
  inboxSourceIdForRetry,
  normalizeInboxTriage,
  type QueueMessageResponse,
  queueMessage,
  type RestoredInboxTriage,
  restoreFailedQueue,
  restoreQueue,
  sendPausedMessage,
  subscribeServerDispatch,
  useRestoredInboxTriage,
  withdrawMessageDetailed,
} from "@/lib/conversations/thread-inbox";
import { useThreadInbox } from "@/lib/conversations/use-thread-inbox";
import { workerKeys } from "@/lib/conversations/workers";
import { t } from "@/lib/i18n";
import { newId } from "@/lib/new-id";
import type { TriageOverrideAction } from "../../../../../shared/interaction-protocol";
import {
  OPEN_TOOL_CALL_CREDIT_MS,
  openToolCallPending,
  persistFailedFrontendResults,
} from "./chat-helpers";

type UseChannelInboxParams = {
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
  keptVisibility: {
    get: () => boolean;
    subscribe: (listener: () => void) => () => void;
  };
  modelQueryClient: QueryClient;
  noteRunProgress: React.RefObject<() => void>;
  onOpenSideChatRef: React.RefObject<
    ((initialQuestion?: string) => void) | undefined
  >;
  onAttachNextRun?: (nextRunId: string, commandId?: string) => void;
  reconcileStoredTail: () => Promise<void>;
  runProgressAt: React.RefObject<number>;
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
  sendInFlightRef: React.RefObject<boolean>;
  setRunsInFlight: (value: React.SetStateAction<number>) => void;
  setTurnsInFlight: (value: React.SetStateAction<number>) => void;
  skillCommands: readonly CommandOption[];
  stopRequestedRef: React.RefObject<boolean>;
  turnFailure: React.RefObject<string | null>;
  turnsInFlight: number;
  turnsRef: React.RefObject<number>;
};

export function useChannelInbox(params: UseChannelInboxParams) {
  const {
    agent,
    agentRef,
    channel,
    keptVisibility,
    modelQueryClient,
    noteRunProgress,
    onAttachNextRun,
    onOpenSideChatRef,
    reconcileStoredTail,
    runProgressAt,
    sayRef,
    sendInFlightRef,
    setRunsInFlight,
    setTurnsInFlight,
    skillCommands,
    stopRequestedRef,
    turnFailure,
    turnsInFlight,
    turnsRef,
  } = params;

  const restoredInboxTriage = useRestoredInboxTriage(channel.threadId);
  const [rawTriageByMessageId, setRawTriageByMessageId] = useState<
    ReadonlyMap<string, RestoredInboxTriage>
  >(() => new Map());
  /** 刚刚直插并被后端立即持久化为正式消息（如 delegated_parallel）的瞬态占位，待历史同步拉回同 id 正式消息后自动让位，绝不造成刷新双影。 */
  const [pendingPersistedMessages, setPendingPersistedMessages] = useState<
    ReadonlyMap<string, Message>
  >(() => new Map());
  const [triageClock, setTriageClock] = useState(() => Date.now());

  const attachNextRun = useCallback(
    (nextRunId: string, commandId?: string) => {
      stopRequestedRef.current = false;
      onAttachNextRun?.(nextRunId, commandId);
    },
    [onAttachNextRun, stopRequestedRef],
  );

  useEffect(() => {
    void channel.threadId;
    setRawTriageByMessageId(new Map());
    setPendingPersistedMessages(new Map());
  }, [channel.threadId]);

  useEffect(
    () =>
      subscribeServerDispatch((threadId) => {
        if (threadId === channel.threadId) stopRequestedRef.current = false;
      }),
    [channel.threadId, stopRequestedRef],
  );

  useEffect(() => {
    if (pendingPersistedMessages.size === 0 && rawTriageByMessageId.size === 0)
      return;
    const prune = () => {
      const messages = agent.messages;
      const ids = new Set(messages.map((message) => message.id));
      setPendingPersistedMessages((prev) => {
        if (prev.size === 0) return prev;
        let changed = false;
        const next = new Map(prev);
        for (const id of prev.keys()) {
          if (ids.has(id)) {
            next.delete(id);
            changed = true;
          }
        }
        return changed ? next : prev;
      });
      setRawTriageByMessageId((prev) => {
        if (prev.size === 0) return prev;
        const index = new Map(messages.map((message, at) => [message.id, at]));
        let changed = false;
        const next = new Map(prev);
        for (const [id, info] of prev) {
          const at = index.get(id);
          if (at === undefined) continue;
          if (info.status === "detecting" || info.status === "parallel")
            continue;
          const hasReply = messages
            .slice(at + 1)
            .some(
              (message) =>
                message.role === "assistant" &&
                typeof message.content === "string" &&
                message.content.trim().length > 0,
            );
          if (hasReply) {
            next.delete(id);
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    };
    prune();
    const subscription = agent.subscribe({ onMessagesChanged: prune });
    return () => subscription.unsubscribe();
  }, [agent, pendingPersistedMessages, rawTriageByMessageId]);

  useEffect(() => {
    if (pendingPersistedMessages.size === 0) return;
    const timers = [...pendingPersistedMessages.keys()].map((id) =>
      setTimeout(() => {
        setPendingPersistedMessages((prev) => {
          if (!prev.has(id)) return prev;
          const next = new Map(prev);
          next.delete(id);
          return next;
        });
      }, 15_000),
    );
    return () => {
      for (const timer of timers) clearTimeout(timer);
    };
  }, [pendingPersistedMessages]);

  useWindowEvent("chisabot-transcript-truncated", (event) => {
    const detail = (
      event as CustomEvent<{
        threadId?: string;
        removed?: string[];
        all?: boolean;
      }>
    ).detail;
    if (!detail || detail.threadId !== channel.threadId) return;
    const removed = new Set(detail.removed ?? []);
    setPendingPersistedMessages((prev) => {
      if (prev.size === 0) return prev;
      if (detail.all) return new Map();
      let changed = false;
      const next = new Map(prev);
      for (const id of removed) {
        if (next.delete(id)) changed = true;
      }
      return changed ? next : prev;
    });
    setRawTriageByMessageId((prev) => {
      if (prev.size === 0) return prev;
      if (detail.all) return new Map();
      let changed = false;
      const next = new Map(prev);
      for (const id of removed) {
        if (next.delete(id)) changed = true;
      }
      return changed ? next : prev;
    });
  });

  const recordInboxTriage = useCallback(
    (
      messageId: string,
      body: QueueMessageResponse,
      submittedMessage?: Message,
    ) => {
      const mergedPayload: InboxTriagePayload = {
        ...body.triage,
        ...(body.committedAction !== undefined
          ? { committedAction: body.committedAction }
          : {}),
        ...(body.overrideEligible !== undefined
          ? { overrideEligible: body.overrideEligible }
          : {}),
        ...(body.overrideAction !== undefined
          ? { overrideAction: body.overrideAction }
          : {}),
        ...(body.overrideExpiresAt !== undefined
          ? { overrideExpiresAt: body.overrideExpiresAt }
          : {}),
        ...(body.demotedWorkerId !== undefined
          ? { demotedWorkerId: body.demotedWorkerId }
          : body.demotedWorker?.id !== undefined
            ? { demotedWorkerId: body.demotedWorker.id }
            : {}),
        ...(body.demotedTaskTitle !== undefined
          ? { demotedTaskTitle: body.demotedTaskTitle }
          : body.demotedWorker?.title !== undefined
            ? { demotedTaskTitle: body.demotedWorker.title }
            : {}),
        ...(body.workerId !== undefined ? { workerId: body.workerId } : {}),
        ...(body.workerTitle !== undefined
          ? { workerTitle: body.workerTitle }
          : {}),
        ...(body.statusSnapshot !== undefined
          ? { statusSnapshot: body.statusSnapshot }
          : {}),
        ...(body.messageId !== undefined ? { messageId: body.messageId } : {}),
      };
      const normalized = normalizeInboxTriage(messageId, mergedPayload, {
        status: body.status,
        steerAction: body.steerAction,
        workerId:
          body.demotedWorkerId ?? body.demotedWorker?.id ?? body.workerId,
        workerTitle:
          body.demotedTaskTitle ??
          body.demotedWorker?.title ??
          body.workerTitle,
      });
      const resolvedMessageId = normalized?.messageId ?? messageId;
      if (normalized) {
        setRawTriageByMessageId((prev) => {
          const next = new Map(prev);
          if (resolvedMessageId !== messageId) next.delete(messageId);
          next.set(resolvedMessageId, normalized);
          return next;
        });
      } else {
        setRawTriageByMessageId((prev) => {
          if (!prev.has(messageId)) return prev;
          const next = new Map(prev);
          next.delete(messageId);
          return next;
        });
      }
      if (typeof body.nextRunId === "string" && body.nextRunId.trim()) {
        attachNextRun(body.nextRunId, body.commandId);
      }
      const isDelegatedOrDemoted =
        normalized?.committedAction === "delegated_parallel" ||
        normalized?.committedAction === "delegated_new_to_background" ||
        normalized?.committedAction === "demoted_current_to_background" ||
        normalized?.committedAction === "demote_pending_safe_boundary" ||
        normalized?.status === "parallel" ||
        body.status === "delegated" ||
        body.steerAction === "delegated";
      if (isDelegatedOrDemoted && submittedMessage) {
        setPendingPersistedMessages((prev) => {
          const next = new Map(prev);
          next.set(resolvedMessageId, {
            ...submittedMessage,
            id: resolvedMessageId,
          });
          return next;
        });
      }
      if (normalized?.taskId || isDelegatedOrDemoted) {
        void modelQueryClient.invalidateQueries({
          queryKey: workerKeys.thread(channel.threadId),
        });
        void reconcileStoredTail();
      }
    },
    [attachNextRun, channel.threadId, modelQueryClient, reconcileStoredTail],
  );

  /*
   * 运行中发送消息（遵守 BusySendMode 与 ⌘/Ctrl+Enter 临时反转）：
   * - `"queue"`：直接进服务端待发队列并在 `QueueDock` 呈现，绝不写进主对话流；
   * - `"smart"`：走 AI 智能分诊（打断 / 原任务转后台 / 状态快答），150ms 防抖过渡后收敛。
   */
  const queueToServer = useCallback(
    async (
      draft: ComposerDraft,
      modeOverride?: BusySendMode,
    ): Promise<"queued" | "send" | "failed"> => {
      if (
        draft.commandIds.includes("side") ||
        /^\/side(?:\s+|$)/i.test(draft.text)
      ) {
        const initialQuestion = draft.text
          .replace(/^\/side(?:\s+|$)/i, "")
          .trim();
        onOpenSideChatRef.current?.(initialQuestion || undefined);
        return "queued";
      }
      const mode: BusySendMode = inboxPausedFor(channel.threadId)
        ? "queue"
        : (modeOverride ?? getBusySendMode());
      const messageId = newId();
      const message = {
        id: messageId,
        role: "user",
        content: toMessageContent(draft.text.trim(), draft.attachments),
        metadata: { createdAt: new Date().toISOString() },
      } as Message;
      if (mode === "smart") {
        setRawTriageByMessageId((prev) => {
          const next = new Map(prev);
          next.set(messageId, {
            messageId,
            status: "detecting",
            canOverride: false,
          });
          return next;
        });
      }
      let recordedTriage = false;
      const outcome = await queueMessage(
        channel.threadId,
        { message, skillIds: draft.commandIds },
        messageId,
        {
          mode,
          awaitActiveMs: BUSY_SEND_AWAIT_ACTIVE_MS,
          parkWhenInactive: true,
          onResponse: (body) => {
            const hasTriageSignal =
              body.triage !== undefined ||
              body.committedAction !== undefined ||
              body.overrideEligible !== undefined ||
              body.overrideAction !== undefined ||
              body.overrideExpiresAt !== undefined ||
              body.statusSnapshot !== undefined ||
              body.workerId !== undefined ||
              body.demotedWorkerId !== undefined ||
              body.demotedWorker !== undefined ||
              body.steerAction !== undefined;
            if (hasTriageSignal && mode !== "queue") {
              recordedTriage = true;
              recordInboxTriage(messageId, body, message);
            } else if (
              typeof body.nextRunId === "string" &&
              body.nextRunId.trim()
            ) {
              attachNextRun(body.nextRunId, body.commandId);
            }
          },
        },
      );
      if (outcome !== "queued" || !recordedTriage) {
        setRawTriageByMessageId((prev) => {
          if (!prev.has(messageId)) return prev;
          const next = new Map(prev);
          next.delete(messageId);
          return next;
        });
      }
      if (outcome !== "queued") {
        setPendingPersistedMessages((prev) => {
          if (!prev.has(messageId)) return prev;
          const next = new Map(prev);
          next.delete(messageId);
          return next;
        });
      }
      return outcome;
    },
    [attachNextRun, channel.threadId, recordInboxTriage, onOpenSideChatRef],
  );

  const retryInboxItem = useCallback(
    (item: InboxQueuedMessage) => {
      void queueMessage(
        channel.threadId,
        item.message
          ? { message: item.message, skillIds: item.skillIds }
          : item.text,
        item.id,
        {
          mode: item.deliveryMode === "queue" ? "queue" : "steer",
          onResponse: (body) => recordInboxTriage(item.id, body, item.message),
        },
      ).then((outcome) => {
        if (outcome === "send") {
          const text = item.text.trim();
          const contentOverride = item.message?.content;
          if (!text && contentOverride === undefined) return;
          const resolvedSkillInstructions = (item.skillIds ?? [])
            .map(
              (id) =>
                skillCommands.find((command) => command.id === id)?.prompt,
            )
            .filter((instruction): instruction is string =>
              Boolean(instruction),
            );
          const skillInstructions =
            resolvedSkillInstructions.length > 0
              ? resolvedSkillInstructions
              : (item.message?.metadata?.chisabotInbox?.skillInstructions ??
                []);
          // 只有服务端确实保留的 paused/held 项才带 inboxSourceId 走 resumeOne；
          // 本地 failed 项服务端没有对应行，传了必然 409。
          const sourceId = inboxSourceIdForRetry(item);
          void sayRef
            .current(text, skillInstructions, [], contentOverride, sourceId)
            .catch((error) => {
              const reason =
                error instanceof Error && error.message
                  ? error.message
                  : t("channelChat.sendFailedLater");
              restoreFailedQueue(channel.threadId, [
                { ...item, status: "failed", error: reason },
              ]);
            });
        }
      });
    },
    [channel.threadId, recordInboxTriage, sayRef, skillCommands],
  );

  const sendPausedInboxItem = useCallback(
    (id: string) => {
      void sendPausedMessage(channel.threadId, id).catch((error) => {
        toast.error(
          error instanceof Error && error.message
            ? error.message
            : t("channelChat.sendFailedLater"),
        );
      });
    },
    [channel.threadId],
  );

  const withdrawInboxItem = useCallback(
    (id: string) => {
      setPendingPersistedMessages((prev) => {
        if (!prev.has(id)) return prev;
        const next = new Map(prev);
        next.delete(id);
        return next;
      });
      setRawTriageByMessageId((prev) => {
        if (!prev.has(id)) return prev;
        const next = new Map(prev);
        next.delete(id);
        return next;
      });
      void withdrawMessageDetailed(channel.threadId, id).then((res) => {
        if (!res.withdrawn) {
          toast.error(
            res.alreadyRead
              ? t("channelChat.messageReadByAi")
              : t("channelChat.withdrawUnconfirmed"),
          );
        }
      });
    },
    [channel.threadId],
  );

  const handleTriageOverride = useCallback(
    async (messageId: string, override: TriageOverrideAction) => {
      const response = await tryClient(
        `/api/conversations/threads/${encodeURIComponent(channel.threadId)}/inbox`,
        {
          method: "PATCH",
          body: { id: messageId, action: "triage_override", override },
        },
      );
      if (!response.ok) {
        const body = (await response.json().catch(() => null)) as {
          code?: unknown;
          error?: unknown;
          message?: unknown;
          committedAction?: unknown;
          workerId?: unknown;
          workerTitle?: unknown;
          triage?: InboxTriagePayload;
        } | null;
        const isWorkspaceConflict =
          body?.code === "workspace_conflict" ||
          body?.error === "workspace_conflict";
        const serverMessage = isWorkspaceConflict
          ? t("channelChat.workspaceBusy")
          : typeof body?.error === "string" && body.error.trim()
            ? body.error.trim()
            : typeof body?.message === "string" && body.message.trim()
              ? body.message.trim()
              : "";
        if (response.status === 409) {
          // 临界点已被消费或任务已达不可逆阶段：立即优雅收起纠偏胶囊并同步最新状态。
          const updated = normalizeInboxTriage(
            messageId,
            body?.triage || body?.committedAction
              ? {
                  ...body?.triage,
                  ...(body?.committedAction !== undefined
                    ? { committedAction: body.committedAction }
                    : {}),
                  overrideEligible: false,
                }
              : undefined,
            {
              workerId:
                typeof body?.workerId === "string" ? body.workerId : undefined,
              workerTitle:
                typeof body?.workerTitle === "string"
                  ? body.workerTitle
                  : undefined,
            },
          );
          setRawTriageByMessageId((prev) => {
            const next = new Map(prev);
            const existing = prev.get(messageId);
            if (updated) {
              next.set(messageId, { ...updated, canOverride: false });
            } else if (existing) {
              const {
                recommendedOverride: _dropOverride,
                overrideExpiresAt: _dropExp,
                ...rest
              } = existing;
              next.set(messageId, {
                ...rest,
                canOverride: false,
                updatedAt: new Date().toISOString(),
              });
            }
            return next;
          });
          toast.info(serverMessage || t("channelChat.executionSynced"));
          await Promise.all([
            modelQueryClient.invalidateQueries({
              queryKey: workerKeys.thread(channel.threadId),
            }),
            restoreQueue(channel.threadId),
          ]);
          return;
        }
        throw new Error(serverMessage || t("triage.switchFailed"));
      }
      const body = (await response.json()) as {
        committedAction?: unknown;
        overrideEligible?: unknown;
        overrideAction?: unknown;
        overrideExpiresAt?: unknown;
        triage?: InboxTriagePayload;
        workerId?: unknown;
        workerTitle?: unknown;
      } | null;
      const normalized = normalizeInboxTriage(
        messageId,
        {
          ...body?.triage,
          ...(body?.committedAction !== undefined
            ? { committedAction: body.committedAction }
            : {}),
          overrideEligible: body?.overrideEligible === true,
          ...(body?.overrideAction !== undefined
            ? { overrideAction: body.overrideAction }
            : {}),
          ...(body?.overrideExpiresAt !== undefined
            ? { overrideExpiresAt: body.overrideExpiresAt }
            : {}),
        },
        {
          status:
            override === "switch_to_parallel" ||
            override === "restore_interrupted_to_background"
              ? "delegated"
              : "queued",
          steerAction:
            override === "switch_to_parallel" ||
            override === "restore_interrupted_to_background"
              ? "delegated"
              : "next-step",
          workerId:
            typeof body?.workerId === "string" ? body.workerId : undefined,
          workerTitle:
            typeof body?.workerTitle === "string"
              ? body.workerTitle
              : undefined,
        },
      );
      if (normalized) {
        setRawTriageByMessageId((prev) => {
          const next = new Map(prev);
          next.set(messageId, normalized);
          return next;
        });
      }
      await Promise.all([
        modelQueryClient.invalidateQueries({
          queryKey: workerKeys.thread(channel.threadId),
        }),
        restoreQueue(channel.threadId),
      ]);
    },
    [channel.threadId, modelQueryClient],
  );
  /** 为收件箱补发与移交恢复等非 say 路径统一补齐看门狗，流挂起时及时 detach 避免永久锁死。 */
  // biome-ignore lint/correctness/useExhaustiveDependencies: conversationClient 是模块级网关对象，列上只是声明「这个回调靠它」，不变
  const runBoundedAgentTurn = useCallback(
    async (options: { agent: typeof agent }) => {
      noteRunProgress.current();
      const target = options.agent;
      const runPromise = conversationClient.runAgent(options);
      const stopTimedOutRun = target.watchdogStop();
      const lastProgressAt = () =>
        Math.max(
          runProgressAt.current,
          target.lastActivityTimestamp(),
          openToolCallPending(agentRef.current?.messages ?? target.messages)
            ? runProgressAt.current + OPEN_TOOL_CALL_CREDIT_MS
            : 0,
        );
      const race = await raceSendWatchdog(runPromise, {
        afterMs,
        timeoutMs: SEND_REPLY_WATCHDOG_MS,
        lastProgressAt,
      });
      if (race === "timeout") {
        stopTimedOutRun();
        reportBudgetEvent("SEND_REPLY_HANG");
        void reconcileStoredTail();
        void runPromise.catch(() => undefined);
        throw new Error(t("channelChat.answerTimeout"));
      }
      return await runPromise;
    },
    [conversationClient, reconcileStoredTail],
  );
  const runInboxTurn = useCallback(
    async (options: { agent: typeof agent }) => {
      turnsRef.current += 1;
      setTurnsInFlight(turnsRef.current);
      sendInFlightRef.current = true;
      stopRequestedRef.current = false;
      turnFailure.current = null;
      setRunsInFlight((count) => count + 1);
      try {
        const result = await runBoundedAgentTurn(options);
        if (
          !stopRequestedRef.current &&
          (await persistFailedFrontendResults(
            channel.threadId,
            options.agent.messages,
          ))
        ) {
          turnFailure.current =
            unfinishedTurnReason(options.agent.messages as never, new Set()) ??
            t("channelChat.toolFailed");
        }
        return result;
      } finally {
        setRunsInFlight((count) => Math.max(0, count - 1));
        turnsRef.current = Math.max(0, turnsRef.current - 1);
        setTurnsInFlight(turnsRef.current);
        if (turnsRef.current === 0) sendInFlightRef.current = false;
      }
    },
    [
      runBoundedAgentTurn,
      channel.threadId,
      stopRequestedRef,
      turnsRef,
      setTurnsInFlight,
      turnFailure,
      setRunsInFlight,
      sendInFlightRef,
    ],
  );
  useThreadInbox(channel.threadId, agent, runInboxTurn as never, {
    pullServerTurns: false,
    turnRunning: turnsInFlight > 0,
    canFlush: () => turnsRef.current === 0 && turnFailure.current === null,
  });

  /**
   * Component buttons speak as user turns without forcing every transcript card to re-render.
   *
   * The rejection is swallowed HERE rather than left to the void, and that is not a style choice:
   * `say` throws on a failed turn now (see `turnFailure`), and a voided promise with nothing on the
   * end of it is an unhandled rejection — in this repository's test runner, a failure attributed to
   * whichever test happened to be running when it surfaced. There is nothing to restore for this
   * caller either way: the words came from a button inside a rendered card, not from a box somebody
   * is still holding, and the failed turn is already reported by `runError` under the transcript.
   */
  const askFromComponent = useCallback(
    (text: string) => {
      const said = text.trim();
      if (!said) return;
      const paused = inboxPausedFor(channel.threadId);
      // 正在回答或队列暂停时：进收件箱走当前 BusySendMode（§38.1），不再报「代理仍在处理另一个请求」。
      if (
        paused ||
        turnsRef.current > 0 ||
        agentRef.current.isLiveTurnRunning
      ) {
        const messageId = newId();
        void queueMessage(channel.threadId, said, messageId, {
          mode: paused ? "queue" : getBusySendMode(),
          onResponse: (body) => recordInboxTriage(messageId, body),
        }).then((outcome) => {
          if (outcome === "send")
            void sayRef.current(said).catch(() => undefined);
        });
        return;
      }
      void sayRef.current(said).catch(() => undefined);
    },
    [channel.threadId, turnsRef, sayRef, agentRef, recordInboxTriage],
  );
  // 右栏面板（不在这棵组件树里）里的「问一句」发 chisabot-ask 事件（DESIGN.md §29）：发到当前对话。
  useWindowEvent("chisabot-ask", (event) => {
    const detail = (event as CustomEvent<unknown>).detail;
    if (!detail || typeof detail !== "object") return;
    const { text, targetPath } = detail as {
      text?: unknown;
      targetPath?: unknown;
    };
    if (
      typeof text === "string" &&
      targetPath === composerTargetPath(channel.id) &&
      targetPath === currentChatTargetPath() &&
      keptVisibility.get()
    )
      askFromComponent(text);
  });

  const demoteCurrentTurn = useCallback(async () => {
    const messageId = newId();
    const outcome = await queueMessage(
      channel.threadId,
      t("channelChat.moveToBackground"),
      messageId,
      {
        mode: "smart",
        onResponse: (body) => recordInboxTriage(messageId, body),
      },
    );
    if (outcome === "send")
      await sayRef
        .current(t("channelChat.moveToBackground"))
        .catch(() => undefined);
  }, [channel.threadId, recordInboxTriage, sayRef]);

  return {
    askFromComponent,
    demoteCurrentTurn,
    handleTriageOverride,
    pendingPersistedMessages,
    queueToServer,
    rawTriageByMessageId,
    restoredInboxTriage,
    retryInboxItem,
    runBoundedAgentTurn,
    sendPausedInboxItem,
    setTriageClock,
    triageClock,
    withdrawInboxItem,
  };
}

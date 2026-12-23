import type { Message } from "@ag-ui/core";
import { useRef } from "react";
import { toMessageContent } from "@/components/channels/attachment-parts";
import { ChatStarters } from "@/components/channels/chat-intro";
import { ConversationView } from "@/components/channels/conversation-view";
import { toast } from "@/components/ui/toast";
import { useExternalConnection } from "@/hooks";
import {
  type BotCoreAdmissionHandle,
  beginBotCoreAdmission,
  waitForBotCoreSave,
} from "@/lib/agent-core/core-admission";
import { type ApprovalInboxData, dismissPersonQuestion } from "@/lib/approvals";
import { botLifecycleKeys } from "@/lib/bot-lifecycle/queries";
import { settleDraftChannel } from "@/lib/channels/draft-channel";
import {
  type AgentChannel,
  type ChannelSummary,
  channelKeys,
} from "@/lib/channels/queries";
import type { Attachment } from "@/lib/chat/attachment-state";
import { ConversationScopeProvider } from "@/lib/chat/conversation-scope";
import { tryOpenActiveModelPicker } from "@/lib/chat/quote-event";
import { noteSendWhileBusy } from "@/lib/chat/send-scroll";
import { conversationClient } from "@/lib/chat/session-client";
import { objectConnectionKey } from "@/lib/connection-key";
import { readSync } from "@/lib/conversations/bot-thread";
import {
  CONNECTION_LOST_REASON,
  decideSendWatchdogAction,
  raceSendWatchdog,
  reportBudgetEvent,
  SEND_REPLY_WATCHDOG_MS,
  SEND_UNREACHABLE_REASON,
  SEND_WATCHDOG_MS,
  SendDeliveryUnknownError,
  sendReachedServer,
  settleDroppedTurn,
  storedTurnAnswered,
} from "@/lib/conversations/connection-drop";
import { ConversationProvider } from "@/lib/conversations/conversation";
import { shouldStopOnGlobalEscape } from "@/lib/conversations/held-supplements";
import { afterMs, joinWithin } from "@/lib/conversations/join-thread";
import { MessageActionsContext } from "@/lib/conversations/regenerate";
import { repairUnansweredToolCalls } from "@/lib/conversations/repair-history";
import {
  isPausedHoldAdmissionError,
  pausedForApproval,
  stoppedReason,
  unfinishedTurnReason,
} from "@/lib/conversations/stopped-turn";
import { withStoredTail } from "@/lib/conversations/thread-activity";
import {
  inboxState,
  reconcilePausedHold,
  rememberOwnMessage,
  useInboxPaused,
} from "@/lib/conversations/thread-inbox";
import {
  HISTORY_RETRY_DELAYS_MS,
  INITIAL_TAIL_MESSAGES,
  readThreadMessages,
} from "@/lib/conversations/thread-messages";
import { messagesStructurallyEqual } from "@/lib/conversations/use-conversation-sync";
import { useHotkey } from "@/lib/hotkeys/use-hotkey";
import { assertModelSelectionNotSaving } from "@/lib/model-selection/mutations";
import { newId } from "@/lib/new-id";
import { panelAuthoringForwardedProps, panelKeys } from "@/lib/panels/api";
import { queryClient } from "@/query-client";
import { conversationCommandId } from "../../../../shared/conversation-command";
import type { ChannelActivitySignature } from "./channel-chat/chat-helpers";
import {
  describeAttachments,
  JOIN_DEADLINE_MS,
  mergeStoredMessages,
  messageText,
  OPEN_TOOL_CALL_CREDIT_MS,
  openToolCallPending,
  persistFailedFrontendResults,
  SEND_WITHOUT_RUNTIME_AFTER_MS,
  sameActivity,
  saysActivity,
  turnAnswered,
} from "./channel-chat/chat-helpers";
import { useChannelActivitySync } from "./channel-chat/use-channel-activity-sync";
import { useChannelBusy } from "./channel-chat/use-channel-busy";
import { useChannelCommands } from "./channel-chat/use-channel-commands";
import { useChannelControls } from "./channel-chat/use-channel-controls";
import { useChannelHistory } from "./channel-chat/use-channel-history";
import { useChannelInbox } from "./channel-chat/use-channel-inbox";
import { useChannelParallelTasks } from "./channel-chat/use-channel-parallel-tasks";
import { useChannelRunState } from "./channel-chat/use-channel-run-state";
import { useChannelSayFail } from "./channel-chat/use-channel-say-fail";
import { useChannelSeedFlush } from "./channel-chat/use-channel-seed-flush";
import { useChannelSessionState } from "./channel-chat/use-channel-session-state";
import { useChannelStopResend } from "./channel-chat/use-channel-stop-resend";
import { useChannelTelemetry } from "./channel-chat/use-channel-telemetry";
import { useChannelView } from "./channel-chat/use-channel-view";
import { VoiceCallSheet } from "./channel-chat/voice-call-sheet";

export type {
  IdleInboxEpochState,
  QuietRunProbeAction,
} from "./channel-chat/chat-helpers";

export {
  applyIdleInboxTick,
  channelHistoryNotice,
  decideQuietRunProbeAction,
  HISTORY_UNAVAILABLE_NOTICE,
  mergeStoredMessages,
  mergeWindowedMessages,
  nextIdleInboxCheck,
  OPEN_TOOL_CALL_CREDIT_MS,
  openToolCallPending,
  QUIET_RUN_PROBE_MS,
  QUIET_RUN_UNANSWERED_LIMIT,
  turnAnswered,
} from "./channel-chat/chat-helpers";
export { toMessageContent };

export function ChannelChat({
  channel,
  runtimeAgentId,
  onOpenSideChat,
  onBusyChange,
}: {
  channel: AgentChannel;
  runtimeAgentId: string;
  onOpenSideChat?: (initialQuestion?: string) => void;
  onBusyChange?: (busy: boolean) => void;
}) {
  const {
    agent,
    agentProfiles,
    agentRef,
    cached,
    channelAgentId,
    connectionStatus,
    coreBlockedMessageRef,
    coreNotReady,
    coreNotReadyRef,
    draftProfile,
    early,
    earlyRead,
    freshDraft,
    isReady,
    isReadyRef,
    joinGatePromise,
    joinGateSettledRef,
    keptVisibility,
    modelMissingRef,
    modelQueryClient,
    mountReadOk,
    needsSetup,
    onBusyChangeRef,
    onOpenSideChatRef,
    openJoinGate,
    openReadyGate,
    readyGatePromise,
    seed,
    seedRef,
    seedSending,
    sendInFlightRef,
    sendLocked,
    setSeedSending,
    setThreadLive,
    threadLive,
    threadLiveEpochRef,
  } = useChannelSessionState({
    channel,
    onBusyChange,
    onOpenSideChat,
    runtimeAgentId,
  });

  const {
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
  } = useChannelHistory({
    agentRef,
    channel,
    freshDraft,
    isReady,
    openReadyGate,
    runtimeAgentId,
    seed,
  });

  /**
   * 从新建页带着第一句话进来的对话（`seed`）：线程刚由 POST /api/channels 建好，服务器上什么都没有，
   * 接入回放和读历史都只会拿回空的，却要排在第一条消息前面（实测约 0.8 秒）。这一次挂载就跳过，直接放行。
   * 只管挂载后的第一次；之后 agent 换了等原因重跑这段，照常接入、读存储。
   */
  const freshThread = useRef(seed !== null);

  // Join the gateway socket, restore durable history, then release the first-message gate.
  useExternalConnection(
    isReady
      ? `${objectConnectionKey(conversationClient)}\0${objectConnectionKey(agent)}\0${channel.threadId}\0${runtimeAgentId}\0${objectConnectionKey(retryHistoryRead)}`
      : false,
    () => {
      let current = true;
      const version = ++historyReadVersion.current;
      if (freshThread.current) {
        freshThread.current = false;
        setRestoring(false);
        setJoined(true);
        openJoinGate.current();
        return () => {
          current = false;
        };
      }

      void (async () => {
        try {
          // Bounded, and finished when it returns; `join-thread.ts` has why that matters.
          agent.setConnectSnapshotLimit?.(INITIAL_TAIL_MESSAGES);
          await joinWithin({
            connect: conversationClient.connectAgent({ agent }),
            deadline: afterMs(JOIN_DEADLINE_MS),
            detach: () => agent.detachActiveRun(),
          });
        } catch {
          /*
           * A join that throws is a join that is over. It must not take the gate with it: everything
           * typed afterwards waits on that gate, so a throw here would silence the conversation
           * rather than degrade it. History is restored below either way.
           */
        }

        try {
          // 打开时已经开始读了（和接入同时）；只用一次，待当前生效挂载真正读取完毕后再清空，兼容 StrictMode 双挂载不丢预取。
          const pendingRead = earlyRead.current;
          const stored = await (pendingRead ??
            readThreadMessages(channel.threadId, runtimeAgentId, {
              tail: INITIAL_TAIL_MESSAGES,
            }));
          if (pendingRead && current && earlyRead.current === pendingRead) {
            earlyRead.current = null;
          }
          const isCurrent = current && version === historyReadVersion.current;
          if (isCurrent) mountReadOk.current = stored.availability === "ready";
          if (isCurrent) {
            // The gateway snapshot can lag the store. Keep its valid local rows even when the
            // corresponding stored row is unreadable, while restoring other readable additions.
            const messages = mergeStoredMessages(
              agent.messages,
              stored.messages,
            );
            if (messages !== agent.messages) agent.setMessages(messages);
          }
          /*
           * Said on screen rather than only counted. A turn the history store holds and this app cannot
           * parse is left out of the transcript, and a record people read back must not have a hole in
           * it that nothing accounts for. Set even when nothing was restored: a thread whose every turn
           * is unreadable is exactly the case where silence would read as "this conversation is empty".
           */
          if (isCurrent) {
            setUnreadable(stored.unreadable);
            setHistoryAvailability(stored.availability);
            // A gateway snapshot may be partial; neither it nor a later send proves this read succeeded.
            setHistoryReadFailed(stored.availability === "unavailable");
            if (stored.availability === "ready") {
              noteHistoryWindow(stored);
            } else if (stored.availability === "unavailable") {
              /*
               * 不挡输入：下面的 finally 照常放行第一条消息，重试在后台进行。全部失败后才轮到
               * channelHistoryNotice 判断要不要提示（只在什么都没恢复出来时）。
               */
              setRetryingHistory(true);
              void (async () => {
                try {
                  for (const delayMs of HISTORY_RETRY_DELAYS_MS) {
                    await new Promise((resolve) =>
                      setTimeout(resolve, delayMs),
                    );
                    if (!current) return;
                    if (await retryHistoryRead()) return;
                  }
                } finally {
                  if (current) setRetryingHistory(false);
                }
              })();
            }
          }
        } finally {
          // Cleared on failure too: placeholders over an empty transcript promise messages that are
          // never coming.
          if (current) setRestoring(false);
          // 接入结束（不管成败）：从这里起 `agent.isRunning` 说的是「服务器真在写」，不再是 connect（见 `joining`）。
          if (current) setJoined(true);
          // Release even on join/restore failure; the gate orders messages, not withholds them.
          openJoinGate.current();
        }
      })();

      return () => {
        current = false;
      };
    },
  );
  const {
    activity,
    onJoinedActivity,
    reconcileStoredTail,
    resendingRef,
    syncControl,
  } = useChannelActivitySync({
    agent,
    agentRef,
    channel,
    joinGatePromise,
    joinGateSettledRef,
    runtimeAgentId,
    sendInFlightRef,
    setThreadLive,
    threadLiveEpochRef,
  });
  useExternalConnection(
    `${objectConnectionKey(onJoinedActivity)}\0${channel.threadId}\0${runtimeAgentId}`,
    (_key, signal) => {
      let wasRunning = false;
      return onJoinedActivity((value) => {
        const finished = wasRunning && !value.running;
        wasRunning = value.running;
        if (!finished) return;
        void (async () => {
          // 给回放 / 实时流一点时间收尾；这台自己在跑（刚又发了一句）时不动。
          await new Promise((resolve) => setTimeout(resolve, 600));
          if (signal.aborted) return;
          const current = agentRef.current;
          if (
            current.isRunning ||
            turnsRef.current > 0 ||
            sendInFlightRef.current
          )
            return;
          const stored = await readThreadMessages(
            channel.threadId,
            runtimeAgentId,
            { tail: INITIAL_TAIL_MESSAGES },
          );
          if (signal.aborted || stored.availability === "unavailable") return;
          const latest = agentRef.current;
          if (
            latest.isRunning ||
            turnsRef.current > 0 ||
            sendInFlightRef.current
          )
            return;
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
        })();
      });
    },
  );

  /*
   * A turn nobody here streamed, surfaced while the channel is open.
   *
   * A relayed handoff answer runs on the server and lands in this thread with no browser attached.
   * The roster hears about it — the activity socket patches the channel-list cache — but this
   * transcript restores history once, on mount, and would show the new turn only after leaving and
   * coming back. So it watches that same cache: when this channel's `lastMessageAt` advances to a
   * moment a Bot authored, the durable history is read again. Riding the roster's own cache rather
   * than a second subscription means "the sidebar updated" and "the transcript refreshes" are the
   * one signal, and cannot drift apart.
   *
   * The same merge as mount places a recovered durable prefix before its shared local anchors,
   * preserving current content and local-only messages in both the transcript and the next run.
   *
   * Retried briefly, because the roster is patched when the turn is on record with the runner and
   * the platform's read of the thread can be a beat behind it.
   */
  useExternalConnection(
    `${channel.id}\0${channel.threadId}\0${objectConnectionKey(joinGatePromise)}\0${runtimeAgentId}`,
    () => {
      const rosterRow = (): ChannelSummary | undefined =>
        queryClient
          .getQueryData<{
            pages: { channels: ChannelSummary[] }[];
          }>(channelKeys.list())
          ?.pages.flatMap((page) => page.channels)
          .find((row) => row.id === channel.id);
      const authoredActivity = (): ChannelActivitySignature | null => {
        const summary = rosterRow();
        // Only a Bot's turn is news here; a person's own line arrives through the run that sent it.
        if (
          !summary ||
          summary.lastMessageAgentId === null ||
          summary.lastMessageAt === null ||
          summary.lastMessage === null
        ) {
          return null;
        }
        return {
          agentId: summary.lastMessageAgentId,
          at: summary.lastMessageAt,
          text: summary.lastMessage,
        };
      };

      const initialActivity = authoredActivity();
      let lastSeen = initialActivity;
      // 挂上时左栏列表里有没有这条对话（哪怕最后一句还是空的）；没有就是冷打开、列表还没到。
      let rosterKnown = rosterRow() !== undefined;
      let cancelled = false;

      const pull = () => {
        const version = ++historyReadVersion.current;
        const isCurrent = () =>
          !cancelled && version === historyReadVersion.current;
        void (async () => {
          for (const delayMs of [0, 750, 1500]) {
            if (delayMs > 0) {
              await new Promise((resolve) => setTimeout(resolve, delayMs));
            }
            if (!isCurrent()) return;
            const stored = await readThreadMessages(
              channel.threadId,
              runtimeAgentId,
              { tail: INITIAL_TAIL_MESSAGES },
            );
            if (!isCurrent()) return;
            if (stored.availability === "unavailable") {
              /*
               * 刷新失败不提示：这只是「别处新到的一条回复」没拉下来，屏幕上的会话完好，下一次
               * 活动还会再拉。以前这里会把「较早的消息暂时无法加载」挂到输入框上方。
               */
              continue;
            }
            // A ready read owns the notice even when every readable id is already on screen.
            setUnreadable(stored.unreadable);
            setHistoryAvailability("ready");
            setHistoryReadFailed(false);
            const current = agentRef.current;
            const messages = mergeStoredMessages(
              current.messages,
              stored.messages,
            );
            if (
              messages === current.messages ||
              messagesStructurallyEqual(messages, current.messages)
            ) {
              continue;
            }
            current.setMessages(messages);
            return;
          }
        })();
      };

      /*
       * 打开时左栏说的那一句：等打开时那次读存储（和接入）结束再看。读到了这一句就不再读（DESIGN.md §83，
       * 不再连读三遍）；存储落后（还没有这一句）时照旧重试，等它写进来。
       */
      const settleInitial = (initial: ChannelActivitySignature) => {
        void (async () => {
          await joinGatePromise;
          if (
            !cancelled &&
            !sameActivity(selfReportedBotActivity.current, initial) &&
            !(
              mountReadOk.current &&
              saysActivity(agentRef.current.messages, initial.text)
            )
          ) {
            pull();
          }
        })();
      };
      const listKey = channelKeys.list();
      const unsubscribe = queryClient.getQueryCache().subscribe((event) => {
        if (event.type !== "updated" && event.type !== "added") return;
        const queryKey = event.query.queryKey;
        if (
          queryKey.length < listKey.length ||
          !listKey.every((part, index) => queryKey[index] === part)
        ) {
          return;
        }
        const arrived = !rosterKnown && rosterRow() !== undefined;
        if (arrived) rosterKnown = true;
        const activity = authoredActivity();
        if (activity && !sameActivity(activity, lastSeen)) {
          lastSeen = activity;
          if (sameActivity(selfReportedBotActivity.current, activity)) return;
          /*
           * 冷打开（刷新 / 直接打开链接）时左栏列表常常比对话详情晚到：聊天已经挂上，列表才第一次出现。
           * 这不是「别处新说了一句」，是打开时本该看到的那一句——按上面打开时的规则处理，不马上 pull()。
           * 以前这里会和打开时那次读存储同时发出，since 都为空，整份历史读两遍（0.1.110 验收）。
           */
          if (arrived) settleInitial(activity);
          else pull();
        }
      });
      if (initialActivity) settleInitial(initialActivity);
      return () => {
        cancelled = true;
        unsubscribe();
      };
    },
  );
  const { composerCommands, historyNotice, skillCommands } = useChannelCommands(
    {
      agent,
      agentRef,
      channel,
      historyAvailability,
      historyReadFailed,
      onOpenSideChat,
      onOpenSideChatRef,
      restoring,
      retryingHistory,
      runtimeAgentId,
      unreadable,
    },
  );
  const {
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
  } = useChannelRunState({
    agentRef,
    channel,
    runtimeAgentId,
  });

  /**
   * Everything `say` does once it has something worth sending, split out so the counter it is
   * wrapped in covers every way out of here, a throw included.
   */
  const deliver = async (
    trimmed: string,
    skillInstructions: string[],
    attachments: Attachment[],
    /** 重新生成 / 编辑后重发（§67）：原样发这份内容（带着原来的附件段），不再从文字和附件拼。 */
    contentOverride?: Message["content"],
    inboxSourceId?: string,
    admission?: BotCoreAdmissionHandle,
    /** 非破坏性重新生成时复用已保留的父用户消息 ID，不重复插入第二条用户消息。 */
    regeneration?: { parentId: string; revision: string },
  ) => {
    const admissionSeq = admission?.seq;
    // 核心引擎未就绪：发送前 fail-closed 拦截，避免已确认不可用的运行时发出去后才失败。
    if (coreNotReadyRef.current) {
      const message =
        coreBlockedMessageRef.current ??
        "当前核心引擎暂时不可用，消息发送已暂停，请先完成上方修复后再发送。";
      toast.error(message);
      throw new Error(message);
    }
    // 当前模型下线时，保留草稿并直接打开当前对话的模型列表。
    if (modelMissingRef.current) {
      const message =
        "当前模型已失效（不在可用模型列表中），这一条没有发出去，请在下方更换模型后再发送。";
      toast.error(message);
      tryOpenActiveModelPicker();
      throw new Error(message);
    }
    // An open custom-panel authoring session for this Bot rides along, so the server hands the Bot
    // its draft tools for that session (see server/src/index.ts handoffForActor). Asked for now, in
    // parallel with the waits below, instead of after them: it is one more round trip that used to
    // sit in front of every `/run`.
    const panelAuthoringRead = panelAuthoringForwardedProps(
      runtimeAgentId,
      trimmed,
      () =>
        void modelQueryClient.invalidateQueries({
          queryKey: panelKeys.session(runtimeAgentId),
        }),
    );
    // Awaited below; a rejection before that point must not surface as unhandled.
    panelAuthoringRead.catch(() => undefined);
    if (!isReadyRef.current) {
      await Promise.race([
        readyGatePromise,
        afterMs(SEND_WITHOUT_RUNTIME_AFTER_MS),
      ]);
    }

    /*
     * EVERY TURN WAITS FOR THE JOIN, not just the first of a new channel: a message added while the
     * connect is in flight is erased by it either way. Unbounded only in appearance — the join
     * effect bounds itself and opens this gate from a `finally`. If that effect never ran there is
     * no runtime agent, and no connect in flight to wait on.
     */
    if (isReadyRef.current && !joinGateSettledRef.current) {
      await joinGatePromise;
    }

    // Every wait is behind us, so this is the agent the screen is actually rendering. Read once and
    // used throughout, so the message, the repair and the run cannot land on two different agents.
    // A model or core engine write may have started while readiness or history was being awaited.
    assertModelSelectionNotSaving(modelQueryClient, runtimeAgentId);
    await waitForBotCoreSave(modelQueryClient, runtimeAgentId, {
      sinceSeq: admissionSeq,
    });
    if (stopRequestedRef.current) {
      stopRequestedRef.current = false;
      throw new Error("已停止发送。");
    }
    const target = agentRef.current;
    const existingMessageIds = new Set(
      target.messages.map((message) => message.id),
    );

    setRunError(null);
    turnFailure.current = null;
    connectionDropped.current = false;
    assistantMessagesBeforeRun.current = new Set(
      target.messages
        .filter((message) => message.role === "assistant")
        .map((message) => message.id),
    );
    awaitingReply.current = true;

    /*
     * THE SKILL GOES IN FRONT OF THE MESSAGE, AS A SYSTEM TURN. A `/` chip is one token in the
     * composer; what it stands for is the instruction added here, ahead of what the person typed, so
     * the Bot reads the job before the request.
     *
     * A system message rather than text prepended to theirs, because the two are not the same kind
     * of thing: the transcript should show what a person said, and pasting the skill into their
     * words puts sentences in their mouth and makes the reply quote instructions back at them.
     *
     * `transcriptMessages` draws user and assistant turns, so this never appears on screen — the
     * chip is what says a skill was used, and it stays visible in the message they sent.
     */
    for (const instruction of skillInstructions) {
      target.addMessage({
        content: instruction,
        id: newId(),
        role: "system",
      });
    }

    const userMessageId = regeneration?.parentId ?? newId();
    rememberOwnMessage(userMessageId);
    const regenerationProps = regeneration
      ? { chisabotRegenerateRevision: regeneration.revision }
      : undefined;
    const commandId = conversationCommandId(userMessageId, regenerationProps);
    if (!regeneration) {
      target.addMessage({
        content: contentOverride ?? toMessageContent(trimmed, attachments),
        id: userMessageId,
        metadata: { createdAt: new Date().toISOString() },
        role: "user",
      } as Message);
    }

    let panelAuthoring: Awaited<typeof panelAuthoringRead>;
    try {
      panelAuthoring = await panelAuthoringRead;
    } catch (error) {
      awaitingReply.current = false;
      target.setMessages(
        target.messages.filter((message) => existingMessageIds.has(message.id)),
      );
      throw error;
    }
    // 人在这段等待里按了停止：撤回刚加入列表的消息、也不要开 run，把字交回输入框（composer 收到失败会还原）。
    if (stopRequestedRef.current) {
      stopRequestedRef.current = false;
      awaitingReply.current = false;
      target.setMessages(
        target.messages.filter((message) => existingMessageIds.has(message.id)),
      );
      throw new Error("已停止发送。");
    }
    // 面板会话读取期间若触发了核心或模型切换，必须在真正调用 runAgent 发包前再次等待落盘并通过 fail-closed 校验。
    try {
      assertModelSelectionNotSaving(modelQueryClient, runtimeAgentId);
      await waitForBotCoreSave(modelQueryClient, runtimeAgentId, {
        sinceSeq: admissionSeq,
      });
      if (stopRequestedRef.current) {
        stopRequestedRef.current = false;
        throw new Error("已停止发送。");
      }
    } catch (error) {
      awaitingReply.current = false;
      target.setMessages(
        target.messages.filter((message) => existingMessageIds.has(message.id)),
      );
      throw error;
    }
    // 草稿对话（A1）说了第一句：从这里起它是一段普通对话，离开时不删；服务端记下这条后它进列表。
    settleDraftChannel(channel.id);
    report(trimmed || describeAttachments(attachments), null);

    // Providers reject later turns if prior tool calls have no result; repair before sending.
    const repaired = repairUnansweredToolCalls(target.messages);
    if (repaired !== target.messages) {
      target.setMessages(repaired as typeof target.messages);
    }

    setRunsInFlight((count) => count + 1);
    try {
      /*
       * DOG-01 实机 FAIL（v0.1.18）：sync 仍通时 connection-drop 的 10s unreachable 不会触发；
       * `/run` 被同线程超大 connect 回放拖住（或 runAgent 挂起）→ 乐观气泡静默几十秒、刷新消失。
       * 这里给 run 加硬超时：超时后停掉、查落库；没落库就可见失败并让外层把草稿放回输入框。
       */
      noteRunProgress.current();
      runEventSeenRef.current = false;
      const runPromise = conversationClient.runAgent({
        agent: target,
        ...(panelAuthoring || inboxSourceId || regenerationProps
          ? {
              forwardedProps: {
                ...panelAuthoring,
                ...regenerationProps,
                ...(inboxSourceId
                  ? {
                      chisabotInboxResume: {
                        sourceId: inboxSourceId,
                        messageId: userMessageId,
                      },
                    }
                  : {}),
              },
            }
          : {}),
      });
      const stopTimedOutRun = target.watchdogStop();
      // 本轮已正式发包，立即释放接纳租约与重发截断标记，避免占用至长流式结束。
      serverTruncation.current = null;
      admission?.release();
      /**
       * 看门狗问的「最近一次有进展」的三类证词：这一轮的 run 事件（模型在写、工具结果在回来…）；
       * 浏览器里正在跑的前端工具（`computer_run_command` 那种，执行期间没有任何事件，15 分钟额度）；
       * 服务端在飞的工具调用（同样 15 分钟额度——它在飞期间流里没有任何事件，调用 START
       * 就是最后一次事件，额度自然从它的起点算）。判定见 openToolCallPending。
       */
      const lastProgressAt = () =>
        Math.max(
          runProgressAt.current,
          openToolCallPending(agentRef.current?.messages ?? target.messages)
            ? runProgressAt.current + OPEN_TOOL_CALL_CREDIT_MS
            : 0,
        );
      const race = await raceSendWatchdog(runPromise, {
        afterMs,
        timeoutMs: SEND_WATCHDOG_MS,
        lastProgressAt,
      });
      if (race === "timeout") {
        let persisted: boolean | null =
          target.isCommandAccepted(commandId) || runEventSeenRef.current;
        if (!persisted && regeneration) {
          // The parent existed before this click. Its presence cannot confirm
          // admission of a new answer, even if both history and inbox are up.
          persisted = await target.confirmCommand(commandId);
        } else if (!persisted) {
          /*
           * 落库检查要两个证人都问：messages 表（普通回合）和服务端收件箱（正在回答时
           * 发来的消息走 join/排队路径，只进收件箱不进 messages）。单看 messages 会把
           * 一条安全躺在收件箱里、等着被当前回合读走的消息误判成「没发出去」。
           */
          const [stored, inbox] = await Promise.all([
            readThreadMessages(channel.threadId, runtimeAgentId, {
              from: userMessageId,
            }).catch(() => null),
            inboxState(channel.threadId).catch(() => null),
          ]);
          persisted = sendReachedServer({
            stored:
              stored != null && stored.availability === "ready"
                ? stored.messages.some(
                    (message) => message.id === userMessageId,
                  )
                : null,
            queued:
              inbox != null
                ? inbox.items.some((item) => item.id === userMessageId)
                : null,
          });
        }
        // A commands POST may still be preparing its agent before it writes either witness.
        // Negative history/inbox reads cannot authorize a new command while admission is pending.
        if (persisted === false && target.transport === "commands")
          persisted = null;
        // First-bound decision without reply race yet.
        // Only abort the agent if the message never reached the server (`hang`). Calling
        // `stopAgent` unconditionally after 12s killed active backend tool runs (e.g. a 14s
        // `panel_refresh` or `web_fetch`) with `HERMES_RUN_CANCELLED: This run was stopped.`.
        const first = decideSendWatchdogAction({
          firstRace: "timeout",
          persisted,
        });
        if (first.kind === "hang" || first.kind === "unverified") {
          /*
           * hang（两个证人都读到、都说没有）才立即停：请求真的没到，停掉挂着的请求、放锁，免得它迟到
           * 落地变成没人知道的幽灵回合。unverified（证人瞎了，不能说没到）不停——可能正在落地或正在
           * 跑，一刀下去正好杀掉活回合；清理交给对账，证不出再动手（reconcileLandedSend 的 onGiveUp）。
           */
          if (first.kind === "hang") stopTimedOutRun();
          reportBudgetEvent(first.budget);
          failRef.current(first.reason);
          reconcileLandedSend(
            userMessageId,
            first.reason,
            trimmed,
            Boolean(regeneration),
            first.kind === "unverified" ? stopTimedOutRun : undefined,
          );
          // Let runPromise settle so the session counters clear.
          void runPromise.catch(() => undefined);
          throw first.kind === "unverified"
            ? new SendDeliveryUnknownError(first.reason)
            : new Error(first.reason);
        }
        // Message reached the server; wait longer for a slow model, but still bound
        // (CR-P1-03): unbounded await here wedged runsInFlight / composer forever.
        const raceReply = await raceSendWatchdog(runPromise, {
          afterMs,
          timeoutMs: SEND_REPLY_WATCHDOG_MS,
          lastProgressAt,
        });
        const second = decideSendWatchdogAction({
          firstRace: "timeout",
          persisted: true,
          replyRace: raceReply,
        });
        if (second.kind === "reply_hang") {
          stopTimedOutRun();
          reportBudgetEvent(second.budget);
          failRef.current(second.reason);
          reconcileLandedSend(userMessageId, second.reason, trimmed, true);
          void runPromise.catch(() => undefined);
          /*
           * 不在这里 throw、也不 await runPromise（刚被停掉，多半以 HERMES_RUN_CANCELLED
           * 拒绝，抛出去殊途同归）。交给下面统一的 turnFailure 出口按 turnAnswered 判定：
           * 消息已落库、这一轮做出过东西（工具步骤/半截回答在屏上）就只挂原因不回填草稿——
           * 直接 throw 会让 composer 把已发出的原句塞回输入框，重试时和 transcript 里那条重复发。
           * 什么都没做成才走 throw，照旧恢复草稿让人重发。
           */
        } else {
          await runPromise;
        }
      } else {
        await runPromise;
      }
    } catch (error) {
      if (!target.isCommandAccepted(commandId)) throw error;
      // The message is already in the server's command log. Keep a failed execution in the
      // transcript; restoring its draft would offer to send the accepted command a second time.
      if (!stopRequestedRef.current && !connectionDropped.current) {
        if (isPausedHoldAdmissionError(error)) {
          const held = await reconcilePausedHold(
            channel.threadId,
            userMessageId,
          );
          if (held) {
            awaitingReply.current = false;
            turnFailure.current = null;
            return "";
          }
        }
        failRef.current(stoppedReason(error));
      }
    } finally {
      setRunsInFlight((count) => Math.max(0, count - 1));
    }
    if (!stopRequestedRef.current)
      await persistFailedFrontendResults(channel.threadId, target.messages);

    /*
     * 流断了而不是模型出错（DESIGN.md §89）：问服务器这一轮怎样了。只读——不重发消息，设备命令不会再跑一遍。
     * 还在跑 → 不报错，接入同步（§64）几秒内接上、接着往下写；已经答完 → 读回存下的回答；
     * 都不是（服务重启 / 一直连不上）→ 说「和 ChisaBot 的连接断了」，并把没有结果的步骤收起来，卡片不再一直转。
     */
    if (connectionDropped.current && awaitingReply.current) {
      connectionDropped.current = false;
      const outcome = await settleDroppedTurn({
        running: async () => {
          const reply = await readSync(runtimeAgentId, channel.threadId);
          if (reply === "unsupported") return "unsupported";
          return reply?.thread && reply.thread.threadId === channel.threadId
            ? reply.thread.running
            : null;
        },
        answered: async () => {
          const stored = await readThreadMessages(
            channel.threadId,
            runtimeAgentId,
            { from: userMessageId },
          );
          if (stored.availability === "unavailable") return null;
          if (!storedTurnAnswered(stored.messages as never, userMessageId))
            return false;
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
          return true;
        },
      });
      if (outcome === "lost" || outcome === "unreachable") {
        const current = agentRef.current;
        const closed = repairUnansweredToolCalls(current.messages);
        if (closed !== current.messages)
          current.setMessages(closed as typeof current.messages);
        if (outcome === "unreachable") reportBudgetEvent("SEND_UNREACHABLE");
        failRef.current(
          outcome === "unreachable"
            ? SEND_UNREACHABLE_REASON
            : CONNECTION_LOST_REASON,
        );
      } else {
        awaitingReply.current = false;
        activity.kick();
      }
    }

    /*
     * 整轮跑完了，既没报错、也不是断流（§100）：看看是不是「做了几步就没下文」。最后一条是工具结果
     * （工具出错 / 续轮到上限，会话客户端 不再发起下一轮），或者一条空回复——都要在聊天里说清楚并给「重试」，
     * 不能静默结束。等审批卡、用户自己按停止的不算（awaitingReply 已被放下 / 最后一条是没有结果的工具调用）。
     */
    if (
      awaitingReply.current &&
      turnFailure.current === null &&
      !pausedForApproval()
    ) {
      const unfinished = unfinishedTurnReason(
        agentRef.current.messages as never,
        existingMessageIds,
      );
      if (unfinished) failRef.current(unfinished);
      else awaitingReply.current = false;
    } else if (pausedForApproval()) {
      awaitingReply.current = false;
    }

    /*
     * A TURN THAT DID NOT HAPPEN FAILS THE SEND, which is the only way anything upstream can tell.
     * See `turnFailure` for why the resolved promise above says nothing about that.
     *
     * AFTER the `finally`, not inside the `try`: the run is over either way, so the counter that
     * draws the Stop button must come down before this throws. Throwing from inside would leave
     * `runsInFlight` high for a run that has already ended.
     *
     * WHAT THE THROW REACHES, so it is clear this is a message and not a crash. The composer's
     * `catch` puts the words and the chips back; `conversation-view.tsx` puts a drained queue back
     * as retryable entries carrying their files. Nothing here reports the failure — `runError` was
     * already set from the same `fail` that set this, and the transcript already draws it — so this
     * adds a retry, not a second sentence.
     *
     * THE MESSAGE STAYS ON SCREEN. `deliver` added it above and nothing takes it away: it is what
     * the failed turn WAS, it is what the notice under it is about, and removing it would delete a
     * partial answer that a mid-stream failure had already produced. The restored draft beside it
     * is the retry, the same way a failed composer send has always put its words back while the
     * transcript kept the turn.
     */
    if (turnFailure.current !== null) {
      /*
       * 这一轮已经有了回答 / 工具调用（中途断的，用户反馈截图：「你好?」之后机器人干了几步、然后
       * 「暂时连不上模型服务」）：这条消息已经是对话的一部分，机器人也接着它做了事。再把字放回输入框，
       * 屏幕上就是「气泡里一份、输入框里又一份」，点重试还会把同一句话再发一遍。所以这时算发出去了：
       * 输入框清空、记下的草稿也清掉（DESIGN.md §88.4）；「重试」从这条消息起重新生成（`retryTurn`）。
       * 什么都没回来就失败的，照旧把字放回去（重试 = 再发一次，先拿掉失败的那份）。
       */
      if (
        !target.isCommandAccepted(commandId) &&
        !turnAnswered(target.messages)
      )
        throw new Error(turnFailure.current);
    }
    return target.messages
      .filter(
        (message) =>
          message.role === "assistant" && !existingMessageIds.has(message.id),
      )
      .map(messageText)
      .filter(Boolean)
      .join("\n\n");
  };
  const { failRef, say, sayRef, stopRequestedRef } = useChannelSayFail({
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
  });
  const {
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
  } = useChannelStopResend({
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
  });
  const {
    fallbackTurns,
    handleStopParallelTask,
    parallelTasks,
    threadWorkers,
  } = useChannelParallelTasks({
    channel,
  });
  const {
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
  } = useChannelInbox({
    agent,
    agentRef,
    channel,
    keptVisibility,
    modelQueryClient,
    noteRunProgress,
    onAttachNextRun: (nextRunId, commandId) => {
      syncControl.current.attachNextRun?.(nextRunId, commandId);
    },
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
  });
  const { joining, setJoined } = useChannelSeedFlush({
    channelId: channel.id,
    modelQueryClient,
    runtimeAgentId,
    sayRef,
    seedRef,
    setRunError,
    setSeedSending,
    turnFailure,
  });
  const { agentLive, chatBusy } = useChannelBusy({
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
  });
  const {
    activeMessages,
    directDeliveryByMessageId,
    displayMessages,
    effectiveTriageByMessageId,
    heldView,
    statusOverlays,
    turnHandoffs,
    workersById,
  } = useChannelView({
    agent,
    cached,
    chatBusy,
    early,
    heldIds,
    inboxQueue,
    pendingPersistedMessages,
    rawTriageByMessageId,
    restoredInboxTriage,
    restoring,
    retryInboxItem,
    seed,
    sendPausedInboxItem,
    setTriageClock,
    stoppedTurns,
    threadId: channel.threadId,
    threadLive,
    threadWorkers,
    triageClock,
    withdrawInboxItem,
  });
  const stopAndRetryRef = useRef(false);
  const inboxPaused = useInboxPaused(channel.threadId);
  useHotkey(
    "stop-generation",
    (event) => {
      if (
        !shouldStopOnGlobalEscape(event, {
          running: chatBusy,
          stopping,
        })
      )
        return false;
      if (!keptVisibility.get()) return false;
      void stopTask();
    },
    {
      enabled: () => chatBusy && !stopping && keptVisibility.get(),
    },
  );
  const { canResend, replyAfter } = useChannelTelemetry({
    activeMessages,
    agentLive,
    channel,
    chatBusy,
    needsSetup,
    regenerate,
    reportRetryRefusal,
    restoring,
    runError,
    runtimeAgentId,
    sendLocked,
    setRunError,
    stopTask,
    stopping,
  });
  const {
    agentOptions,
    canWithdrawLast,
    contextControl,
    leadingControl,
    messageActions,
    modelControl,
    notice,
    setVoiceCallOpen,
    transcriptNotice,
    voiceCallOpen,
    voiceCallPresence,
  } = useChannelControls({
    activity,
    agent,
    agentProfiles,
    agentRef,
    canResend,
    channel,
    chatBusy,
    coreNotReady,
    editAndResend,
    heldView,
    historyNotice,
    isReady,
    needsSetup,
    regenerate,
    restoring,
    retryHistoryRead,
    runBoundedAgentTurn,
    runtimeAgentId,
    say,
    selectBranchAction,
    setRunError,
    setRunsInFlight,
    threadLive,
    turnFailure,
    withdraw,
  });

  return (
    // Activity renderers resolve their agent through this SDK context. It must match useAgent's
    // channel instance so an action continues this thread instead of looking for a default agent.
    <ConversationScopeProvider
      agentId={channelAgentId}
      botId={runtimeAgentId}
      threadId={channel.threadId}
    >
      <ConversationProvider ask={askFromComponent} replyAfter={replyAfter}>
        <MessageActionsContext value={messageActions}>
          <div className="relative isolate flex min-h-0 min-w-0 flex-1 flex-col">
            <ConversationView
              agentName={draftProfile?.name}
              starters={freshDraft && displayMessages.length === 0 && draftProfile ? (
                <ChatStarters agent={draftProfile} disabled={sendLocked || !channel.active} />
              ) : null}
              agentId={runtimeAgentId}
              modelControl={modelControl}
              leadingControl={leadingControl}
              contextControl={contextControl}
              sendBlocked={sendLocked || coreNotReady}
              needsModelSetup={needsSetup && channel.active}
              agents={agentOptions}
              channelId={channel.id}
              draftKey={channel.id}
              scrollKey={channel.id}
              /*
               * THE TURN, not the run. `say` waits for the runtime agent and the join before a run starts,
               * and `agent.isRunning` alone leaves that gap unmarked — which is the one moment the
               * "Thinking" line exists for. Same value as `pending`, deliberately.
               */
              busy={chatBusy}
              threadLive={threadLive}
              joining={joining}
              reconnecting={connectionStatus === "reconnecting"}
              // The `/` menu exposes built-in `/side` plus skills granted to this Bot.
              commands={composerCommands}
              // Readiness is handled by `say`; deletion is the only disabled-chat state.
              disabled={!channel.active}
              messages={displayMessages}
              parallelTasks={parallelTasks}
              onStopParallelTask={handleStopParallelTask}
              triageByMessageId={effectiveTriageByMessageId}
              directDeliveryByMessageId={directDeliveryByMessageId}
              onTriageOverride={handleTriageOverride}
              turnHandoffs={turnHandoffs}
              workersById={workersById}
              statusOverlays={statusOverlays}
              onAttachNextRun={(nextRunId, commandId) => {
                syncControl.current.attachNextRun?.(nextRunId, commandId);
              }}
              onDemoteCurrentTurn={demoteCurrentTurn}
              onStopAndRetryStalled={async () => {
                if (stopAndRetryRef.current) return;
                stopAndRetryRef.current = true;
                try {
                  const accepted = await stopTask();
                  if (!accepted) return;
                  await retryUnanswered();
                } finally {
                  stopAndRetryRef.current = false;
                }
              }}
              hasEarlierHistory={hasEarlierHistory}
              earlierHistoryLoading={earlierHistoryLoading}
              earlierHistoryFailed={earlierHistoryFailed}
              onLoadEarlierHistory={loadEarlierHistory}
              onLoadMessageWindow={loadMessageWindow}
              transcriptNotice={transcriptNotice}
              notice={notice}
              onSubmit={async (draft) => {
                if (
                  draft.commandIds.includes("side") ||
                  /^\/side(?:\s+|$)/i.test(draft.text)
                ) {
                  const initialQuestion = draft.text
                    .replace(/^\/side(?:\s+|$)/i, "")
                    .trim();
                  onOpenSideChatRef.current?.(initialQuestion || undefined);
                  return;
                }
                const admission = beginBotCoreAdmission(
                  modelQueryClient,
                  runtimeAgentId,
                );
                try {
                  assertModelSelectionNotSaving(
                    modelQueryClient,
                    runtimeAgentId,
                  );
                  await waitForBotCoreSave(modelQueryClient, runtimeAgentId, {
                    sinceSeq: admission.seq,
                  });
                  // `draft.agentId` carries the @mentioned coworker, but nothing routes on it yet: this
                  // channel is pinned to one `runtimeAgentId` for the life of its thread, so honouring a
                  // per-message mention is a change to that binding, not to the composer.
                  //
                  // `commandIds` are the `/` chips that survived into the send, in the order they were
                  // typed. Resolved against the same list the menu was built from, so a chip left over from
                  // a skill that has since been revoked resolves to nothing rather than to a stale
                  // instruction — the menu is refetched, and this reads from it.
                  const skillInstructions = draft.commandIds
                    .map(
                      (id) =>
                        skillCommands.find((command) => command.id === id)
                          ?.prompt,
                    )
                    .filter((instruction): instruction is string =>
                      Boolean(instruction),
                    );

                  // §94.7：提交这一刻机器人还在回答 → 这一句是接着聊，不翻页。busy 在按下发送的同时就变 true，
                  // 等这条消息落地、出现在列表里时它已经是 true 了，那时候再判会把每一次发送都当成「回答中」。
                  noteSendWhileBusy(agentLive);
                  const openQuestions = (
                    modelQueryClient.getQueryData<ApprovalInboxData>([
                      "approvals",
                    ])?.questions ?? []
                  ).filter(
                    (q) =>
                      (q.channelId === channel.id ||
                        q.threadId === channel.threadId) &&
                      q.initiatorKind !== "responsibility",
                  );
                  if (openQuestions.length > 0) {
                    void Promise.all(
                      openQuestions.map((q) =>
                        dismissPersonQuestion(q.id).catch(() => null),
                      ),
                    ).then(() => {
                      void modelQueryClient.invalidateQueries({
                        queryKey: ["approvals"],
                      });
                      void modelQueryClient.invalidateQueries({
                        queryKey: botLifecycleKeys.all,
                      });
                    });
                  }
                  await say(
                    draft.text,
                    skillInstructions,
                    draft.attachments,
                    undefined,
                    undefined,
                    admission,
                  );
                } finally {
                  admission.release();
                }
              }}
              /**
               * Stop through the core so the abort signal reaches frontend tools; `say` repairs any
               * unanswered tool call before the next turn.
               */
              onStop={stopTask}
              /*
               * The turn, not the run. A browser action ends one run and starts another, and telling the
               * conversation it is idle in between is what would drain a parked correction into the
               * middle of an answer: a second turn racing the first on one thread, with a fabricated
               * result stitched over a tool call that is still executing.
               */
              pending={agentLive || inboxPaused}
              /*
               * A channel outlives its turns, so it is the screen where waiting is worth offering. A
               * correction typed mid-answer is held here, in this tab, and runs as one follow-up turn the
               * moment this one is over — including when it is over because somebody pressed the button
               * above.
               */
              queueWhileBusy
              restoring={restoring || retryingHistory}
              hydrating={restoring}
              /*
               * The turn, not only the run. DOG-01：`/run` 被拖住时 runsInFlight 已加、但主线程可能来不及
               * 重绘；更要紧的是 joinGate / panelAuthoring 空档里还没有 run——这时也必须能按停止取消发送，
               * 不能干等 watchdog。尚未发包时只撤销本地发送，不能停止其他设备的回合。
               *
               * `chatBusy` 而不是 `agent.isRunning`：打开 / 切换机器人时 connect 期间也是 true，那时按停止
               * 撤掉的是回放本身（见上面的 `joining`）。
               */
              stoppable={chatBusy}
              /*
               * At the END OF THE TRANSCRIPT rather than above the composer, which is where this used to
               * be. A turn that ends without an answer leaves a gap exactly where the reply was going to
               * appear, and the person is already looking at it; an explanation in the composer area is a
               * different part of the screen from the thing it explains.
               *
               * `runError` carries whatever ended the turn, in that thing's own words. A Bot that stopped
               * streaming says so, because the deployment's stall watchdog writes that sentence into the
               * run before closing it; see server/src/channels/stall-guard.ts.
               */
              stopped={runError ?? undefined}
              stoppedTurns={heldView.stops}
              hasQueuedInbox={inboxQueue.some(
                (item) =>
                  item.status === "queued" ||
                  item.status === "held" ||
                  item.status === "paused",
              )}
              stopping={stopping}
              stopFailed={stopRequest.failed}
              onRetryStop={stopRequest.retry}
              fallbacks={fallbackTurns}
              lastSentAt={lastSentAt}
              queueToServer={queueToServer}
              /*
               * The retry resends the restored draft, which adds the message again. Take the failed
               * turn's copy out first, but only when nothing came back under it: a partial answer is
               * part of the conversation and stays.
               */
              onRetryTurn={() => {
                // An admitted command is retried from its stored turn, including a failure
                // before the first token. Its original draft has already been sent.
                const current = agentRef.current;
                const lastUser = current.messages.findLast(
                  (message) => message.role === "user",
                );
                if (
                  !turnAnswered(current.messages) &&
                  !(lastUser && current.isCommandAccepted(lastUser.id))
                )
                  return false;
                void regenerate().catch(reportRetryRefusal);
                return true;
              }}
              onRetryUnanswered={retryUnanswered}
              onWithdrawTurn={canWithdrawLast ? withdrawUnanswered : undefined}
              onBeforeRetry={() => {
                const target = agentRef.current;
                const list = target.messages;
                let lastUser = -1;
                for (let i = list.length - 1; i >= 0; i -= 1) {
                  if (list[i]?.role === "user") {
                    lastUser = i;
                    break;
                  }
                }
                if (lastUser < 0) return;
                const answered = list
                  .slice(lastUser + 1)
                  .some(
                    (message) =>
                      message.role === "assistant" || message.role === "tool",
                  );
                if (answered) return;
                target.setMessages(list.slice(0, lastUser) as typeof list);
                setRunError(null);
              }}
            />
            {voiceCallPresence.mounted ? (
              <VoiceCallSheet
                botId={runtimeAgentId}
                botName={draftProfile?.name}
                channelId={channel.id}
                onCallEnded={() => {
                  void queryClient.invalidateQueries({
                    queryKey: channelKeys.all,
                  });
                }}
                onOpenChange={setVoiceCallOpen}
                open={voiceCallOpen}
              />
            ) : null}
          </div>
        </MessageActionsContext>
      </ConversationProvider>
    </ConversationScopeProvider>
  );
}

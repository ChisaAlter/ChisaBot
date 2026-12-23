import type { RunAgentResult } from "@ag-ui/client";
import type { Message } from "@ag-ui/core";
import type * as React from "react";
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { BotCoreReadinessAlert } from "@/components/agents/bot-core-selector";
import { ContextMeter } from "@/components/agents/context-meter";
import { ModelPicker } from "@/components/agents/model-picker";
import { ModelSetupHint } from "@/components/agents/model-setup-hint";
import { PendingQuestion } from "@/components/approvals/pending-question";
import { toAgentOptions } from "@/components/channels/composer";
import { ToolOutcomeNotice } from "@/components/channels/tool-outcome-notice";
import { PermissionChip } from "@/components/chat/permission-chip";
import { HandoffResumeNotice } from "@/components/computer/handoff-resume-notice";
import { VoiceCallTriggerButton } from "@/components/voice/voice-call-trigger";
import type { BotCoreAdmissionHandle } from "@/lib/agent-core/core-admission";
import type { AgentProfile } from "@/lib/agents/queries";
import type { Attachment } from "@/lib/chat/attachment-state";
import type { ConversationSession } from "@/lib/chat/session-client";
import type { ThreadActivity } from "@/lib/conversations/bot-thread";
import { lastUserIndex } from "@/lib/conversations/regenerate";
import {
  inboxPausedFor,
  unpauseThread,
} from "@/lib/conversations/thread-inbox";
import { useComputerAvailable } from "@/lib/deployment/queries";
import { DURATION_MS, usePresenceMount } from "@/lib/motion";
import { HISTORY_UNAVAILABLE_NOTICE, turnAnswered } from "./chat-helpers";
import { HistoryNotice } from "./history-notice";

type UseChannelControlsParams = {
  activity: {
    onActivity: (listener: (activity: ThreadActivity) => void) => () => void;
    kick: () => void;
  };
  agent: ConversationSession;
  agentProfiles: AgentProfile[] | undefined;
  agentRef: React.RefObject<ConversationSession>;
  canResend: boolean;
  channel: {
    id: string;
    name: string;
    agentIds: string[];
    threadId: string;
    active: boolean;
    lastMessageAt: string | null;
  };
  chatBusy: boolean;
  coreNotReady: boolean;
  editAndResend: (
    messageId: string,
    text: string,
    removedPartIndices?: ReadonlySet<number>,
  ) => Promise<void>;
  heldView: { messages: readonly Message[]; stops: ReadonlySet<string> };
  historyNotice: string | null;
  isReady: boolean;
  needsSetup: boolean;
  regenerate: (assistantMessageId?: string) => Promise<void>;
  restoring: boolean;
  retryHistoryRead: () => Promise<boolean>;
  runBoundedAgentTurn: (options: {
    agent: ConversationSession;
  }) => Promise<RunAgentResult>;
  runtimeAgentId: string;
  say: (
    text: string,
    skillInstructions?: string[],
    attachments?: Attachment[],
    contentOverride?: Message["content"],
    inboxSourceId?: string,
    inheritedAdmission?: BotCoreAdmissionHandle,
    regeneration?: { parentId: string; revision: string },
  ) => Promise<string>;
  selectBranchAction: (messageId: string) => Promise<void>;
  setRunError: (value: React.SetStateAction<string | null>) => void;
  setRunsInFlight: (value: React.SetStateAction<number>) => void;
  threadLive: boolean;
  turnFailure: React.RefObject<string | null>;
  withdraw: (messageId: string) => Promise<void>;
};

export function useChannelControls(params: UseChannelControlsParams) {
  const {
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
  } = params;

  const canWithdrawLast =
    canResend &&
    !turnAnswered(heldView.messages) &&
    lastUserIndex(heldView.messages) >= 0;
  const messageActions = useMemo(
    () => ({
      canAct: canResend,
      regenerate,
      edit: editAndResend,
      withdraw,
      selectBranch: selectBranchAction,
    }),
    [canResend, regenerate, editAndResend, withdraw, selectBranchAction],
  );
  /*
   * 流式时这个组件每个 token 都重渲（它订阅 agent.messages）。输入框那一排控件只认这几个原始值，
   * 元素和数组在这里按值缓存，配合 Composer / ContextMeter 等的 memo，token 不再穿过输入框
   * （jank FIX-PLAN §5 / P2-1）。
   */
  const channelActive = channel.active;
  const channelThreadId = channel.threadId;
  const modelControl = useMemo(
    () => (
      <span className="glass-composer-model-pills inline-flex min-w-0 shrink-0 items-center gap-1.5">
        <ModelPicker agentId={runtimeAgentId} disabled={!channelActive} />
      </span>
    ),
    [runtimeAgentId, channelActive],
  );
  const [voiceCallOpen, setVoiceCallOpen] = useState(false);
  const voiceCallPresence = usePresenceMount(voiceCallOpen, DURATION_MS.exit);
  const leadingControl = useMemo(
    () => (
      <span className="glass-composer-leading-pills inline-flex items-center gap-1">
        <PermissionChip agentId={runtimeAgentId} disabled={!channelActive} />
        <VoiceCallTriggerButton
          disabled={!channelActive}
          onOpen={() => setVoiceCallOpen(true)}
        />
      </span>
    ),
    [runtimeAgentId, channelActive],
  );
  const contextControl = useMemo(
    () => (
      <ContextMeter
        agentId={runtimeAgentId}
        running={chatBusy}
        threadId={channelThreadId}
      />
    ),
    [runtimeAgentId, chatBusy, channelThreadId],
  );
  const agentOptions = useMemo(
    () => toAgentOptions(agentProfiles, channel.agentIds),
    [agentProfiles, channel.agentIds],
  );
  const noticeCallbacksRef = useRef({
    retryHistoryRead,
    say,
    activity,
    runBoundedAgentTurn,
  });
  useLayoutEffect(() => {
    noticeCallbacksRef.current = {
      retryHistoryRead,
      say,
      activity,
      runBoundedAgentTurn,
    };
  });
  const handleRetryHistoryRead = useCallback(
    () => noticeCallbacksRef.current.retryHistoryRead(),
    [],
  );
  const handlePendingQuestionAnswer = useCallback(
    async (response: string) => {
      if (chatBusy || threadLive)
        throw new Error("代理仍在处理另一个请求。请等待或先停止该任务。");
      if (inboxPausedFor(channel.threadId)) {
        const unpaused = await unpauseThread(channel.threadId);
        if (!unpaused)
          throw new Error("队列仍处于暂停状态，回答没有发出，请稍后重试。");
      }
      return noticeCallbacksRef.current.say(response, [], []);
    },
    [channel.threadId, chatBusy, threadLive],
  );
  const handleHandoffResumeRun = useCallback(async () => {
    setRunsInFlight((count) => count + 1);
    try {
      await noticeCallbacksRef.current.runBoundedAgentTurn({
        agent: agentRef.current,
      });
    } finally {
      setRunsInFlight((count) => Math.max(0, count - 1));
    }
  }, [agentRef, setRunsInFlight]);
  const handleToolOutcomeResolved = useCallback(
    (continued: boolean) => {
      if (continued) {
        turnFailure.current = null;
        setRunError(null);
      }
      noticeCallbacksRef.current.activity.kick();
    },
    [turnFailure, setRunError],
  );
  const transcriptNotice = useMemo(
    () =>
      historyNotice ? (
        <HistoryNotice
          onRetry={
            historyNotice === HISTORY_UNAVAILABLE_NOTICE
              ? handleRetryHistoryRead
              : undefined
          }
          text={historyNotice}
        />
      ) : null,
    [historyNotice, handleRetryHistoryRead],
  );
  const noticeReady = isReady && !restoring;
  const computerAvailable = useComputerAvailable();
  const handoffNoticeReady = noticeReady && channelActive;
  const notice = useMemo(
    () => (
      /*
       * Two things can be worth saying at once — a deleted coworker and a history with holes in
       * it — and they are independent, so neither is an `else` for the other.
       */
      <div className="chat-notice-column">
        {/* 机器人在这个对话里问的问题：回答框就放在输入框上面（DESIGN.md §110），
          侧栏那个数点进来之后原来没有任何可做的事。 */}
        <PendingQuestion
          busy={chatBusy || threadLive}
          channelId={channel.id}
          fullWidth
          onAnswer={handlePendingQuestionAnswer}
        />
        {computerAvailable ? (
          <HandoffResumeNotice
            botId={runtimeAgentId}
            agent={agent}
            ready={handoffNoticeReady}
            run={handleHandoffResumeRun}
          />
        ) : null}
        <ToolOutcomeNotice
          agent={agent}
          ready={noticeReady}
          onResolved={handleToolOutcomeResolved}
        />
        {coreNotReady && channelActive ? (
          <BotCoreReadinessAlert agentId={runtimeAgentId} className="mb-2" />
        ) : null}
        {needsSetup && channelActive ? <ModelSetupHint /> : null}
        {channelActive ? null : (
          <p
            className="pb-2 text-sm text-muted-foreground break-words"
            role="status"
          >
            {"这个机器人已被删除。对话还能看，但它不会再回复。"}
          </p>
        )}
      </div>
    ),
    [
      channel.id,
      runtimeAgentId,
      agent,
      computerAvailable,
      handoffNoticeReady,
      noticeReady,
      channelActive,
      chatBusy,
      coreNotReady,
      needsSetup,
      handlePendingQuestionAnswer,
      handleHandoffResumeRun,
      handleToolOutcomeResolved,
      threadLive,
    ],
  );

  return {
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
  };
}

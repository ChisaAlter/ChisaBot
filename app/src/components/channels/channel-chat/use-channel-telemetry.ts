import type { Message } from "@ag-ui/core";
import type * as React from "react";
import { useCallback, useMemo, useRef } from "react";
import { useExternalConnection } from "@/hooks";
import {
  activityOf,
  deriveBotLiveTelemetry,
  publishBotActivity,
  publishBotTelemetry,
  recordCompletedBotTelemetry,
  registerBotRetryHandler,
  registerBotStopHandler,
} from "@/lib/agents/bot-activity";
import { occurrenceFromCallKey } from "@/lib/chat/tool-call-binding";
import { objectConnectionKey } from "@/lib/connection-key";
import { syncComputerMessages } from "@/lib/conversations/computer-tools";
import { replyAfterToolCall } from "@/lib/conversations/conversation";
import { lastUserIndex } from "@/lib/conversations/regenerate";

type UseChannelTelemetryParams = {
  activeMessages: readonly Message[];
  agentLive: boolean;
  channel: {
    id: string;
    name: string;
    agentIds: string[];
    threadId: string;
    active: boolean;
    lastMessageAt: string | null;
  };
  chatBusy: boolean;
  needsSetup: boolean;
  regenerate: (assistantMessageId?: string) => Promise<void>;
  reportRetryRefusal: (error: unknown) => void;
  restoring: boolean;
  runError: string | null;
  runtimeAgentId: string;
  sendLocked: boolean;
  setRunError: (value: React.SetStateAction<string | null>) => void;
  stopTask: () => void;
  stopping: boolean;
};

export function useChannelTelemetry(params: UseChannelTelemetryParams) {
  const {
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
  } = params;

  /*
   * 对话里的选项卡片（CB-090）要知道「这张界面之后用户说了什么」：读一份随渲染更新的引用，函数本身不变，
   * 不会因为新消息让整列卡片的 context 变一次。
   */
  const activeMessagesRef = useRef(activeMessages);
  activeMessagesRef.current = activeMessages;
  const replyAfter = useCallback(
    (toolCallId: string, callKey?: string) =>
      replyAfterToolCall(
        activeMessagesRef.current,
        toolCallId,
        callKey ? occurrenceFromCallKey(toolCallId, callKey) : 0,
      ),
    [],
  );
  useExternalConnection(
    `${runtimeAgentId}\0${objectConnectionKey(activeMessages)}\0${chatBusy ? 1 : 0}`,
    () => {
      syncComputerMessages(runtimeAgentId, activeMessages, chatBusy);
    },
  );
  // 头像变形（DESIGN.md §81）：在跑工具 = working，在跑但没有工具 = thinking；左栏那一行和资料页读这个。
  const liveActivity = activityOf(
    activeMessages,
    chatBusy,
    // 手动停止或出错结束的一轮不跳「做完了」（DESIGN.md §81）。
    stopping || runError !== null,
  );
  const shouldPublishTelemetry = chatBusy || stopping || runError !== null;
  const liveTelemetry = useMemo(
    () =>
      shouldPublishTelemetry
        ? deriveBotLiveTelemetry({
            messages: activeMessages,
            busy: chatBusy,
            stopping,
            runError,
          })
        : null,
    [shouldPublishTelemetry, activeMessages, chatBusy, stopping, runError],
  );
  const stopTaskRef = useRef(stopTask);
  stopTaskRef.current = stopTask;
  useExternalConnection(`${runtimeAgentId}\0${liveActivity ?? ""}`, () =>
    publishBotActivity(runtimeAgentId, liveActivity),
  );
  useExternalConnection(runtimeAgentId, () => () => {
    publishBotTelemetry(runtimeAgentId, null);
  });
  const wasChatBusyRef = useRef(false);
  const telemetrySig = liveTelemetry
    ? `${liveTelemetry.phase}\0${liveTelemetry.toolCategory ?? ""}\0${liveTelemetry.turnPromptExcerpt ?? ""}\0${liveTelemetry.hadTools ? 1 : 0}\0${liveTelemetry.doneLabel ?? ""}\0${liveTelemetry.interruptedKind ?? ""}\0${liveTelemetry.errorTitle ?? ""}\0${liveTelemetry.recentSteps.join("\u001f")}`
    : "";
  useExternalConnection(`${runtimeAgentId}\0${telemetrySig}`, () => {
    if (liveTelemetry) {
      wasChatBusyRef.current =
        chatBusy && liveTelemetry.interruptedKind === null;
      publishBotTelemetry(runtimeAgentId, liveTelemetry);
      return;
    }
    if (wasChatBusyRef.current) {
      wasChatBusyRef.current = false;
      recordCompletedBotTelemetry(
        runtimeAgentId,
        deriveBotLiveTelemetry({
          messages: activeMessagesRef.current,
          busy: false,
        }),
      );
    }
    publishBotTelemetry(runtimeAgentId, null);
  });
  useExternalConnection(chatBusy ? `stop:${runtimeAgentId}` : false, () =>
    registerBotStopHandler(runtimeAgentId, () => stopTaskRef.current()),
  );
  const canResend =
    !agentLive && channel.active && !restoring && !sendLocked && !needsSetup;
  const retryTaskRef = useRef<() => void>(() => {});
  retryTaskRef.current = () => {
    setRunError(null);
    void regenerate().catch(reportRetryRefusal);
  };
  const clearErrorRef = useRef<() => void>(() => {});
  clearErrorRef.current = () => {
    setRunError(null);
  };
  useExternalConnection(
    canResend && lastUserIndex(activeMessages) >= 0
      ? `retry:${runtimeAgentId}`
      : false,
    () =>
      registerBotRetryHandler(
        runtimeAgentId,
        () => retryTaskRef.current(),
        () => clearErrorRef.current(),
      ),
  );

  return {
    canResend,
    replyAfter,
  };
}

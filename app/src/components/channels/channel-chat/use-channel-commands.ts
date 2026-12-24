import type * as React from "react";
import { useMemo, useRef } from "react";
import type { CommandOption } from "@/components/channels/composer";
import { useExternalConnection } from "@/hooks";
import type { ConversationSession } from "@/lib/chat/session-client";
import { usePromptTemplateCommands } from "@/lib/composer/prompt-template-commands";
import { useActiveBot } from "@/lib/conversations/active-bot";
import { rememberTranscript } from "@/lib/conversations/transcript-cache";
import { t } from "@/lib/i18n";
import { useSkillCommands } from "@/lib/plugins/skill-commands";
import { channelHistoryNotice } from "./chat-helpers";

type UseChannelCommandsParams = {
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
  historyAvailability: "ready" | "unavailable";
  historyReadFailed: boolean;
  onOpenSideChat: ((initialQuestion?: string) => void) | undefined;
  onOpenSideChatRef: React.RefObject<
    ((initialQuestion?: string) => void) | undefined
  >;
  restoring: boolean;
  retryingHistory: boolean;
  runtimeAgentId: string;
  unreadable: number;
};

export function useChannelCommands(params: UseChannelCommandsParams) {
  const {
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
  } = params;

  // Tool calls from this conversation act on this coworker's own computer.
  useActiveBot(runtimeAgentId);

  const skillCommands = useSkillCommands(runtimeAgentId);
  const promptTemplateCommands = usePromptTemplateCommands();
  const composerCommands = useMemo<CommandOption[]>(() => {
    const base = [...promptTemplateCommands, ...skillCommands];
    if (!onOpenSideChat) return base;
    return [
      {
        id: "side",
        name: "side",
        description: t("sources.sideDesc"),
        kind: "action",
        run: () => onOpenSideChatRef.current?.(),
      },
      ...base,
    ];
  }, [
    promptTemplateCommands,
    skillCommands,
    onOpenSideChat,
    onOpenSideChatRef,
  ]);
  /*
   * 记下这段对话的样子，下次切回来先画它（DESIGN.md §83）：恢复完成时记一次，离开（切机器人 / 换对话）时
   * 再记一次最新的。agent 会原地改它的数组，所以 `rememberTranscript` 存的是一份拷贝。
   */
  const restoredRef = useRef(false);
  useExternalConnection(
    !restoring ? channel.threadId || "__thread__" : false,
    () => {
      restoredRef.current = true;
      rememberTranscript(channel.threadId, agentRef.current.messages);
    },
  );
  useExternalConnection(channel.threadId || "__thread__", () => {
    const threadId = channel.threadId;
    // 恢复没完成就离开：手里只有回放的一部分，不记（下次会先画出半截）。
    return () => {
      if (restoredRef.current)
        rememberTranscript(threadId, agentRef.current.messages);
    };
  });

  const historyNotice = channelHistoryNotice({
    restoring: restoring || retryingHistory,
    messageCount: agent.messages.length,
    lastMessageAt: channel.lastMessageAt,
    historyAvailability,
    historyReadFailed,
    unreadable,
  });

  return {
    composerCommands,
    historyNotice,
    skillCommands,
  };
}

import type { Message } from "@ag-ui/core";
import type { QueryClient } from "@tanstack/react-query";
import type * as React from "react";
import { useState } from "react";
import { useExternalConnection, useTimeout } from "@/hooks";
import {
  type BotCoreAdmissionHandle,
  takeSeedBotCoreAdmission,
} from "@/lib/agent-core/core-admission";
import { takeFirstMessageSkillInstructions } from "@/lib/channels/start";
import type { Attachment } from "@/lib/chat/attachment-state";
import { t } from "@/lib/i18n";

type UseChannelSeedFlushParams = {
  channelId: string;
  modelQueryClient: QueryClient;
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
  seedRef: React.RefObject<Message | null>;
  setRunError: (value: React.SetStateAction<string | null>) => void;
  setSeedSending: (value: React.SetStateAction<boolean>) => void;
  turnFailure: React.RefObject<string | null>;
};

export function useChannelSeedFlush(params: UseChannelSeedFlushParams) {
  const {
    channelId,
    modelQueryClient,
    runtimeAgentId,
    sayRef,
    seedRef,
    setRunError,
    setSeedSending,
    turnFailure,
  } = params;

  /**
   * Send the create-channel seed once. No waiting of its own: `say` owns that for every turn, and a
   * second copy of the ordering here was the one that could disagree with it.
   */
  useExternalConnection(true, () => {
    const pending = seedRef.current;
    if (!pending) return;
    seedRef.current = null;
    const pendingText =
      typeof pending.content === "string" ? pending.content : "";
    const skillInstructions = takeFirstMessageSkillInstructions(channelId);
    const inheritedAdmission = takeSeedBotCoreAdmission(
      modelQueryClient,
      runtimeAgentId,
      pendingText,
    );

    // 继承 /channel/new 建会话前建立的接纳租约：建会话期间若核心 PUT 先失败，此处严格拦截并展示明确原因。
    void sayRef
      .current(
        pendingText,
        skillInstructions,
        [],
        undefined,
        undefined,
        inheritedAdmission ?? undefined,
      )
      .catch((error) => {
        if (!turnFailure.current) {
          setRunError(
            error instanceof Error && error.message
              ? error.message
              : t("channelChat.sendFailedRetry"),
          );
        }
      })
      .finally(() => {
        inheritedAdmission?.release();
        setSeedSending(false);
      });

    // Keep `seed` in state; transcriptMessages gives it up once the agent holds a user turn.
  });

  /*
   * 挂载时的「接入」不是一轮回答（2026-10-22）。
   *
   * `@conversationClient/core` 的 connect 从开始到回放结束都把 `agent.isRunning` 设成 true（`connectWithoutEventVerification`，
   * 只在那一轮的 finalize 里清掉）。于是每次打开 / 切换机器人 / 从设置回来（留着的那个超过 10 分钟被放掉了），
   * 输入框的发送键先画成「停止机器人」、对话末尾挂一行「思考中」，回放完再收回去——用户看到的就是
   * 「切个机器人像发了一次消息」。更糟的是那个「停止」按下去撤掉的是这一次接入 / 回放本身。
   *
   * 所以把它拆开：接入期间（`joining`）不把 `agent.isRunning` 当成「一轮在回答」；本机真在跑（turnsInFlight /
   * runsInFlight）照旧算忙。接入结束（下面那段 join 的 finally）之后 `agent.isRunning` 若是 true，那就是服务器
   * 真在写（这一段对话在别处被问着），照旧画停止、画思考。兜底 6 秒：接入因为任何原因没有走到 finally
   * （运行时不就绪），也不能让发送键永远不变成停止。
   */
  const [joined, setJoined] = useState(false);
  useTimeout(() => setJoined(true), joined ? null : 6_000);
  /** 这一段对话还在接入（回放 / 读历史）：`agent.isRunning` 这时说的是 connect，不是一轮回答。 */
  const joining = !joined;

  return {
    joining,
    setJoined,
  };
}

import type { Message } from "@ag-ui/core";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { useExternalConnection } from "@/hooks";
import { useBotCoreSaving } from "@/lib/agent-core/core-admission";
import {
  shouldCheckCatalogModelMissing,
  useChatBotCoreReadiness,
} from "@/lib/agent-core/use-chat-core";
import { agentListQueryOptions } from "@/lib/agents/queries";
import { isDraftChannel } from "@/lib/channels/draft-channel";
import {
  seedMessage,
  takeFirstMessage,
} from "@/lib/channels/transcript-messages";
import { useConversationSession } from "@/lib/chat/session-client";
import { useThreadModelOverride } from "@/lib/chat/thread-model-overrides";
import { bindAgentBot } from "@/lib/conversations/active-bot";
import {
  consumePrefetchedInboxState,
  inboxLive,
  inboxState,
} from "@/lib/conversations/thread-inbox";
import {
  consumePrefetchedThreadMessages,
  INITIAL_TAIL_MESSAGES,
  readThreadMessages,
  type StoredThread,
} from "@/lib/conversations/thread-messages";
import { cachedTranscript } from "@/lib/conversations/transcript-cache";
import { useKeptVisibility } from "@/lib/kept-visible";
import { useModelSelectionSaving } from "@/lib/model-selection/hooks";
import {
  agentModelQueryOptions,
  modelCatalogQueryOptions,
} from "@/lib/model-selection/queries";
import { newId } from "@/lib/new-id";
import {
  modelMissingFromCatalog,
  needsChatCredential,
} from "../../../../../shared/model-selection";

type UseChannelSessionStateParams = {
  channel: {
    id: string;
    name: string;
    agentIds: string[];
    threadId: string;
    active: boolean;
    lastMessageAt: string | null;
  };
  onBusyChange: ((busy: boolean) => void) | undefined;
  onOpenSideChat: ((initialQuestion?: string) => void) | undefined;
  runtimeAgentId: string;
};

export function useChannelSessionState(params: UseChannelSessionStateParams) {
  const { channel, onBusyChange, onOpenSideChat, runtimeAgentId } = params;

  const onOpenSideChatRef = useRef(onOpenSideChat);
  onOpenSideChatRef.current = onOpenSideChat;
  const onBusyChangeRef = useRef(onBusyChange);
  onBusyChangeRef.current = onBusyChange;
  const keptVisibility = useKeptVisibility();
  const modelQueryClient = useQueryClient();
  const modelSaving = useModelSelectionSaving(runtimeAgentId);
  const coreSaving = useBotCoreSaving(runtimeAgentId);
  const sendLocked = modelSaving || coreSaving;
  // Mentions are scoped to the channel's permitted agents.
  const { data: agentProfiles, dataUpdatedAt: agentProfilesUpdatedAt } =
    useQuery(agentListQueryOptions());
  const runtimeProfile = agentProfiles?.find(
    (profile) => profile.id === runtimeAgentId,
  );
  const draftProfile = agentProfiles?.find(
    (profile) => profile.id === channel.agentIds[0],
  );
  const { coreNotReady, coreBlockedMessage, modelMode } =
    useChatBotCoreReadiness(
      runtimeAgentId,
      runtimeProfile,
      agentProfilesUpdatedAt,
    );
  const coreNotReadyRef = useRef(coreNotReady);
  coreNotReadyRef.current = coreNotReady;
  const coreBlockedMessageRef = useRef(coreBlockedMessage);
  coreBlockedMessageRef.current = coreBlockedMessage;
  /*
   * 选中的模型还在不在模型列表里（P1，2026-10-20）。space-bunny-free 被下线那天，药丸只是变个颜色，
   * 发出去必然 410、失败卡还说不出原因。现在发送前直接挡下来并说清楚，别浪费一轮。
   * catalog 读不到时不挡（宁可发一次，也不要在网关抽风时把整个输入框锁死）。
   * 仅内置目录模式检查目录可用性，外部提供方托管核心（provider_managed）不误拦截。
   */
  const modelState = useQuery(agentModelQueryOptions(runtimeAgentId));
  const modelCatalog = useQuery(modelCatalogQueryOptions());
  const { modelId } = useThreadModelOverride(channel.threadId);
  const modelMissing = shouldCheckCatalogModelMissing(modelMode)
    ? modelMissingFromCatalog(modelId ? { model: modelId } : modelState.data, modelCatalog.data)
    : false;
  const modelMissingRef = useRef(modelMissing);
  modelMissingRef.current = modelMissing;
  const needsSetup = needsChatCredential(
    modelState.data,
    runtimeProfile?.coreEngine,
  );
  const channelAgentId = `channel:${channel.id}`;
  const { agent, isReady, connectionStatus } = useConversationSession({
    agentId: channelAgentId,
    runtimeAgentId,
    threadId: channel.threadId,
  });

  // 这段对话的工具调用操作这个机器人的计算机，不管用户此刻在看哪段对话（§101）。
  bindAgentBot(agent, runtimeAgentId);

  /**
   * First-message seed from the compose screen. It is taken once per mount and retained until the
   * agent has its own messages because joining a fresh thread can temporarily empty the agent.
   */
  const [seed] = useState<Message | null>(() => {
    const pending = takeFirstMessage(channel.id);
    return pending ? seedMessage(pending, newId()) : null;
  });

  /*
   * 打开时先画什么（DESIGN.md §83）：恢复（接入 + 读存储）完成之前，不把接入回放一段段长出来的样子画出来
   * （那会让滚动容器把每一段当成「刚发的一轮」对齐到顶上，停在半截历史）。先画这台设备上次看到的样子
   * （`transcript-cache`），没有就等存储读到——存储读和接入同时开始，谁也不等谁——再没有就是骨架。
   */
  /**
   * 新话题页上加附件时刚建的草稿对话（A1，`draft-channel.ts`）：它是空的，不用等历史——和带着第一条消息
   * 过来的一样，第一帧就是能写的空对话（不画骨架，跳过来时不闪）。
   */
  const [freshDraft] = useState(() => isDraftChannel(channel.id));
  const [cached] = useState(() =>
    seed === null && !freshDraft ? cachedTranscript(channel.threadId) : null,
  );
  const [early, setEarly] = useState<readonly Message[] | null>(null);
  /**
   * 服务端说这一段还在跑（inbox running，QA #519 P2-2；用户停止 / 停滞后的 paused 不算，见 inboxLive）。和读历史同时发起，好让 transcript
   * 在接入结束、`busy` 变 true 之前就能按进行中画，而不是先挂「没有回答」。
   */
  const [threadLive, setThreadLive] = useState(false);
  /** 单调版本号：防止挂载期 earlyInbox 与后续 /sync 边沿请求乱序覆盖最新状态。 */
  const threadLiveEpochRef = useRef(0);
  const earlyRead = useRef<Promise<StoredThread> | null | undefined>(undefined);
  if (earlyRead.current === undefined) {
    earlyRead.current =
      seed === null && !freshDraft
        ? (consumePrefetchedThreadMessages(channel.threadId, runtimeAgentId, {
            tail: INITIAL_TAIL_MESSAGES,
          }) ??
          readThreadMessages(channel.threadId, runtimeAgentId, {
            tail: INITIAL_TAIL_MESSAGES,
          }))
        : null;
  }
  const earlyInbox = useRef<
    Promise<{ running: boolean; paused?: boolean } | null> | null | undefined
  >(undefined);
  if (earlyInbox.current === undefined) {
    earlyInbox.current =
      seed === null && !freshDraft
        ? (
            consumePrefetchedInboxState(channel.threadId) ??
            inboxState(channel.threadId)
          ).catch(() => null)
        : null;
  }
  /** 打开时那次读存储读到了：接入之后不用为「最后一句是机器人说的」再读一遍。 */
  const mountReadOk = useRef(false);
  useExternalConnection(true, (_key, signal) => {
    const read = earlyRead.current;
    if (!read) return;
    void read.then((stored) => {
      if (
        !signal.aborted &&
        stored.availability === "ready" &&
        stored.messages.length > 0 &&
        !(
          cached !== null &&
          cached.length === stored.messages.length &&
          cached.at(-1)?.id === stored.messages.at(-1)?.id &&
          cached.at(-1)?.content === stored.messages.at(-1)?.content
        )
      )
        setEarly(stored.messages);
    });
  });

  // 打开时就问收件箱这一段还在不在跑 / 等审批（和读历史同时发起，上面 earlyInbox）。
  useExternalConnection(channel.threadId || "__thread__", (_key, signal) => {
    const epoch = ++threadLiveEpochRef.current;
    setThreadLive(false);
    const pending = earlyInbox.current;
    const apply = (state: { running: boolean; paused?: boolean } | null) => {
      if (!signal.aborted && epoch === threadLiveEpochRef.current) {
        if (pending && earlyInbox.current === pending) {
          earlyInbox.current = null;
        }
        setThreadLive(inboxLive(state));
      }
    };
    if (pending) void pending.then(apply);
    else
      void inboxState(channel.threadId)
        .then(apply)
        .catch(() => apply(null));
  });

  /** Cleared by the send-on-mount effect without restarting it. */
  const seedRef = useRef(seed);
  seedRef.current = seed;
  /**
   * 第一句话还在路上：从第一帧起就算「在回答」，「思考中」跟着发送立刻出来。不然第一帧不忙，
   * 记录里把带着这句话的列表当成「已经答完」的样子，要等 `say` 把消息放进 agent、列表变了才画（§68.4）。
   */
  const [seedSending, setSeedSending] = useState(seed !== null);

  /** Promise gate for ordering the first message after the thread join when possible. */
  const joinGateSettledRef = useRef(false);
  const openJoinGate = useRef<() => void>(() => {});
  const joinGate = useRef<Promise<void> | null>(null);
  if (joinGate.current === null) {
    joinGate.current = new Promise<void>((resolve) => {
      openJoinGate.current = () => {
        joinGateSettledRef.current = true;
        resolve();
      };
    });
  }
  const joinGatePromise = joinGate.current;

  /**
   * 本机点了发送、整轮还没从 `say` 出来。比 `agent.isRunning` 早：joinGate / panelAuthoring 空档里
   * sync 不得再开 connect（否则会和即将发出的 `/run` 抢 agent，超大回放时主线程卡住）。
   */
  const sendInFlightRef = useRef(false);

  /** Promise gate so messages typed before runtime readiness wait instead of being discarded. */
  const openReadyGate = useRef<() => void>(() => {});
  const readyGate = useRef<Promise<void> | null>(null);
  if (readyGate.current === null) {
    readyGate.current = new Promise<void>((resolve) => {
      openReadyGate.current = resolve;
    });
  }
  const readyGatePromise = readyGate.current;
  const isReadyRef = useRef(isReady);
  isReadyRef.current = isReady;

  /*
   * THE AGENT IS READ WHEN IT IS USED, NEVER CAPTURED BEFORE A WAIT. `useAgent` hands back a
   * provisional agent until the proxied one is registered, and a different object afterwards. The
   * stale one still runs and still reaches the thread, so the answer is stored and shows up on the
   * next reload while the rendered agent sits empty. `say` waits, so it spans that swap.
   */
  const agentRef = useRef(agent);
  agentRef.current = agent;

  return {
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
  };
}

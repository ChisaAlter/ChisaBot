import type { Message } from "@ag-ui/core";
import type { UseQueryResult } from "@tanstack/react-query";
import type * as React from "react";
import { useMemo } from "react";
import type { DirectDeliveryState } from "@/components/channels/chat-transcript";
import { selectQueueDockItems } from "@/components/channels/composer/queue-dock";
import { useTimeout } from "@/hooks";
import { transcriptMessages } from "@/lib/channels/transcript-messages";
import type { ConversationSession } from "@/lib/chat/session-client";
import { hideHeldSupplements } from "@/lib/conversations/held-supplements";
import {
  type QueuedMessage as InboxQueuedMessage,
  type RestoredInboxTriage,
  useStatusOverlays,
  useTurnHandoffs,
} from "@/lib/conversations/thread-inbox";
import { ACTIVE_WORKER, type WorkerView } from "@/lib/conversations/workers";
import { t } from "@/lib/i18n";
import type { MidTurnTriageInfo } from "../../../../../shared/interaction-protocol";
import { EMPTY_MESSAGES } from "./chat-helpers";

type UseChannelViewParams = {
  agent: ConversationSession;
  cached: readonly Message[] | null;
  chatBusy: boolean;
  early: readonly Message[] | null;
  heldIds: Set<string>;
  inboxQueue: InboxQueuedMessage[];
  pendingPersistedMessages: ReadonlyMap<string, Message>;
  rawTriageByMessageId: ReadonlyMap<string, RestoredInboxTriage>;
  restoredInboxTriage: ReadonlyMap<string, RestoredInboxTriage>;
  restoring: boolean;
  retryInboxItem: (item: InboxQueuedMessage) => void;
  seed: Message | null;
  sendPausedInboxItem: (id: string) => void;
  setTriageClock: (value: React.SetStateAction<number>) => void;
  stoppedTurns: Set<string>;
  threadId?: string;
  threadLive?: boolean;
  threadWorkers: UseQueryResult<WorkerView[], Error>;
  triageClock: number;
  withdrawInboxItem: (id: string) => void;
};

export function useChannelView(params: UseChannelViewParams) {
  const {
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
    threadId,
    threadLive = false,
    threadWorkers,
    triageClock,
    withdrawInboxItem,
  } = params;

  const activeMessages = restoring
    ? (early ?? cached ?? EMPTY_MESSAGES)
    : agent.messages;
  const activeMessagesLength = activeMessages.length;
  const activeMessagesTailId = activeMessages.at(-1)?.id;
  const activeStructuralVersion = restoring ? 0 : agent.structuralVersion();
  const heldView = useMemo(() => {
    void activeMessagesLength;
    void activeMessagesTailId;
    void activeStructuralVersion;
    return hideHeldSupplements(
      transcriptMessages(activeMessages, seed),
      heldIds,
      stoppedTurns,
    );
  }, [
    activeMessages,
    activeMessagesLength,
    activeMessagesTailId,
    activeStructuralVersion,
    seed,
    heldIds,
    stoppedTurns,
  ]);
  // 归属 QueueDock 的排队/暂停/失败项严格不进入主对话流（杜绝假「这一轮没有收到回答」与「已暂停」杂讯）。
  // 空闲态下尚未被认领的 queued 项也收进 QueueDock，避免 inbox 有 queued 项但界面完全不可见。
  const dockIds = useMemo(
    () =>
      new Set(
        selectQueueDockItems(inboxQueue, {
          includeQueued: !chatBusy && !threadLive,
        }).map((item) => item.id),
      ),
    [chatBusy, inboxQueue, threadLive],
  );
  // 运行中智能插话消息直接以正式用户气泡落流（正式历史消息优先，按 messageId 严格去重，彻底消除刷新双影）。
  const displayMessages = useMemo(() => {
    const base = heldView.messages.filter(
      (message) => !dockIds.has(message.id),
    );
    if (inboxQueue.length === 0 && pendingPersistedMessages.size === 0) {
      return base;
    }
    const seen = new Set(base.map((message) => message.id));
    const extras: Message[] = [];
    for (const item of inboxQueue) {
      if (
        item.kind === "worker_result" ||
        dockIds.has(item.id) ||
        seen.has(item.id)
      )
        continue;
      seen.add(item.id);
      extras.push(
        item.message ??
          ({ id: item.id, role: "user", content: item.text } as Message),
      );
    }
    for (const [id, message] of pendingPersistedMessages) {
      if (seen.has(id)) continue;
      seen.add(id);
      extras.push(message);
    }
    return extras.length > 0 ? [...base, ...extras] : base;
  }, [heldView.messages, inboxQueue, dockIds, pendingPersistedMessages]);
  const directDeliveryByMessageId = useMemo(() => {
    if (inboxQueue.length === 0) return undefined;
    const map = new Map<string, DirectDeliveryState>();
    for (const item of inboxQueue) {
      if (item.kind === "worker_result" || dockIds.has(item.id)) continue;
      if (item.status === "failed") {
        map.set(item.id, {
          status: "failed",
          ...(item.error ? { error: item.error } : {}),
          retryLabel: t("common.retry"),
          withdrawLabel: t("msg.withdraw"),
          onRetry: () => retryInboxItem(item),
          onWithdraw: () => withdrawInboxItem(item.id),
        });
      } else if (item.status === "paused" || item.status === "held") {
        map.set(item.id, {
          status: "paused",
          ...(item.status === "paused"
            ? {
                retryLabel: t("transcript.sendThis"),
                onRetry: () => sendPausedInboxItem(item.id),
              }
            : {}),
          withdrawLabel: t("msg.withdraw"),
          onWithdraw: () => withdrawInboxItem(item.id),
        });
      } else {
        map.set(item.id, {
          status: "pending",
          withdrawLabel: t("msg.withdraw"),
          onWithdraw: () => withdrawInboxItem(item.id),
        });
      }
    }
    return map.size > 0 ? map : undefined;
  }, [
    inboxQueue,
    dockIds,
    retryInboxItem,
    sendPausedInboxItem,
    withdrawInboxItem,
  ]);
  // 合并收件箱恢复出的非终态分诊元数据与当前会话实时分诊结果，并在纠偏窗口到期时自动收敛按钮。
  const mergedTriageByMessageId = useMemo(() => {
    if (restoredInboxTriage.size === 0 && rawTriageByMessageId.size === 0) {
      return null;
    }
    const merged = new Map<string, RestoredInboxTriage>();
    for (const [id, info] of restoredInboxTriage) {
      merged.set(id, info);
    }
    for (const [id, info] of rawTriageByMessageId) {
      merged.set(id, info);
    }
    return merged;
  }, [restoredInboxTriage, rawTriageByMessageId]);
  const nextTriageExpiryDelayMs = useMemo(() => {
    if (!mergedTriageByMessageId) return null;
    let soonest = Number.POSITIVE_INFINITY;
    for (const info of mergedTriageByMessageId.values()) {
      if (
        info.canOverride &&
        typeof info.overrideExpiresAt === "number" &&
        info.overrideExpiresAt > triageClock
      ) {
        soonest = Math.min(soonest, info.overrideExpiresAt - triageClock);
      }
    }
    return Number.isFinite(soonest) ? Math.max(50, soonest + 20) : null;
  }, [mergedTriageByMessageId, triageClock]);
  useTimeout(() => setTriageClock(Date.now()), nextTriageExpiryDelayMs);

  // 低置信分诊提示在对应并行任务终态或主线程完成回复后自动收敛退出，避免历史流堆积过期操作钮。
  const effectiveTriageByMessageId = useMemo(() => {
    if (!mergedTriageByMessageId || mergedTriageByMessageId.size === 0) {
      return undefined;
    }
    const workerById = new Map(
      (threadWorkers.data ?? []).map((worker) => [worker.id, worker]),
    );
    const indexById = new Map<string, number>();
    for (let idx = 0; idx < displayMessages.length; idx += 1) {
      indexById.set(displayMessages[idx].id, idx);
    }
    const next = new Map<string, MidTurnTriageInfo>();
    for (const [messageId, info] of mergedTriageByMessageId) {
      let enriched = info;
      if (info.status === "parallel" && info.taskId) {
        const worker = workerById.get(info.taskId);
        if (worker && !ACTIVE_WORKER.includes(worker.status)) {
          continue;
        }
        if (worker?.title && !info.taskTitle && !info.demotedTaskTitle) {
          enriched = { ...info, taskTitle: worker.title };
        }
      } else if (info.status !== "detecting") {
        const at = indexById.get(messageId);
        if (
          at !== undefined &&
          displayMessages
            .slice(at + 1)
            .some(
              (message) =>
                message.role === "assistant" &&
                typeof message.content === "string" &&
                message.content.trim().length > 0,
            )
        ) {
          continue;
        }
      }
      const expired =
        typeof enriched.overrideExpiresAt === "number" &&
        enriched.overrideExpiresAt <= triageClock;
      if (expired && enriched.canOverride) {
        const {
          recommendedOverride: _dropOverride,
          overrideExpiresAt: _dropExp,
          committedAction: _dropAction,
          ...rest
        } = enriched;
        next.set(messageId, { ...rest, canOverride: false });
      } else {
        const {
          overrideExpiresAt: _dropExp,
          committedAction: _dropAction,
          ...publicInfo
        } = enriched;
        next.set(messageId, publicInfo);
      }
    }
    return next.size > 0 ? next : undefined;
  }, [
    mergedTriageByMessageId,
    threadWorkers.data,
    displayMessages,
    triageClock,
  ]);

  const statusOverlays = useStatusOverlays(threadId);
  const turnHandoffs = useTurnHandoffs(threadId);
  const workersById = useMemo(() => {
    const workers = threadWorkers.data ?? [];
    if (workers.length === 0) return undefined;
    return new Map(workers.map((worker) => [worker.id, worker]));
  }, [threadWorkers.data]);

  return {
    activeMessages,
    directDeliveryByMessageId,
    displayMessages,
    effectiveTriageByMessageId,
    heldView,
    statusOverlays,
    turnHandoffs,
    workersById,
  };
}

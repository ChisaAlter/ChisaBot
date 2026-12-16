import type { InfiniteData, QueryClient } from "@tanstack/react-query";
import { useSyncExternalStore } from "react";
import { toast } from "@/components/ui/toast";
import { markChannelDeleted } from "@/lib/agents/deleted-guard";
import { client, tryClient } from "@/lib/client";
import { deleteSchedule, scheduleKeys } from "@/lib/schedules";
import type { ScheduleView } from "../../../../shared/schedules";
import {
  type BotUnreadAttention,
  botConversationTargetsFor,
  hasUnseenActivity,
} from "./latest";
import { type ChannelPage, type ChannelSummary, channelKeys } from "./queries";

export const OPTIMISTIC_UNDO_DURATION_MS = 8000;

const EMPTY_ID_SET: ReadonlySet<string> = new Set<string>();

let undoDurationOverrideForTest: number | null = null;

/** 仅测试使用：临时覆盖乐观撤销倒计时毫秒数（传 null 恢复默认 8000ms）。 */
export function setOptimisticUndoDurationForTest(ms: number | null): void {
  undoDurationOverrideForTest = ms;
}

function resolveUndoDuration(explicitMs?: number): number {
  if (typeof explicitMs === "number" && Number.isFinite(explicitMs)) {
    return Math.max(0, explicitMs);
  }
  if (
    undoDurationOverrideForTest !== null &&
    Number.isFinite(undoDurationOverrideForTest)
  ) {
    return Math.max(0, undoDurationOverrideForTest);
  }
  return OPTIMISTIC_UNDO_DURATION_MS;
}

// ============================================================================
// 侧栏机器人顺序与候选会话快照（由 AppSidebar 最小化同步，供会话删后智能焦点回退读取）
// ============================================================================

export type SidebarChannelOrderSnapshot = {
  orderedBotIds: readonly string[];
  orderedChannels?: readonly ChannelSummary[];
  attentionByBotId?: ReadonlyMap<string, BotUnreadAttention>;
  knownBotIds?: ReadonlySet<string>;
};

let sidebarOrderSnapshot: SidebarChannelOrderSnapshot = {
  orderedBotIds: [],
};

export function setSidebarChannelOrderSnapshot(
  snapshot: SidebarChannelOrderSnapshot,
): void {
  sidebarOrderSnapshot = snapshot;
}

export function getSidebarChannelOrderSnapshot(): SidebarChannelOrderSnapshot {
  return sidebarOrderSnapshot;
}

// ============================================================================
// 关联定时任务删前检查纯函数
// ============================================================================

type ScheduleWithOptionalChannel = ScheduleView & {
  channelId?: string | null;
};

/**
 * 查找绑定到目标会话（channelId / threadId）且仍处于启用或暂停关联态的定时任务。
 * 已结束（done / cancelled）、已标记原对话删除（threadDeleted）或正在乐观待删中的任务不阻塞会话删除。
 */
export function findLinkedSchedulesForChannel(
  schedules: readonly ScheduleView[] | undefined,
  target: { channelId: string; threadId?: string | null },
  ignoredScheduleIds: ReadonlySet<string> = pendingScheduleIdSnapshot,
): ScheduleView[] {
  if (!schedules || schedules.length === 0) return [];
  const { channelId, threadId } = target;
  if (!channelId) return [];

  return schedules.filter((raw) => {
    const schedule = raw as ScheduleWithOptionalChannel;
    if (ignoredScheduleIds.has(schedule.id)) return false;
    if (schedule.threadDeleted) return false;
    if (schedule.status !== "active" && schedule.status !== "paused") {
      return false;
    }
    if (schedule.channelId) {
      return schedule.channelId === channelId;
    }
    if (schedule.source === "im") return false;
    if (schedule.threadId === channelId) return true;
    if (threadId && schedule.threadId === threadId) return true;
    return false;
  });
}

// ============================================================================
// 智能焦点回退纯函数 pickFallbackChannelAfterDelete
// ============================================================================

export type DeleteFallbackRoute =
  | {
      to: "/channel/$channelId";
      params: { channelId: string };
    }
  | {
      to: "/channel/new";
      search: { agent: string };
    }
  | {
      to: "/";
    };

export type PickFallbackChannelInput = {
  deletedChannelId: string;
  channels: readonly ChannelSummary[] | undefined;
  excludedChannelIds?: ReadonlySet<string>;
  deletedAgentIds?: readonly string[];
  orderedBotIds?: readonly string[];
  attentionByBotId?: ReadonlyMap<string, BotUnreadAttention>;
  knownBotIds?: ReadonlySet<string>;
};

function sortPinnedFirstStable(
  channels: readonly ChannelSummary[],
): ChannelSummary[] {
  return [...channels].sort((a, b) => Number(b.pinned) - Number(a.pinned));
}

function pickAdjacentFromSequence(
  sequenceWithDeleted: readonly ChannelSummary[],
  deletedId: string,
  predicate: (channel: ChannelSummary) => boolean,
): ChannelSummary | undefined {
  const idx = sequenceWithDeleted.findIndex((c) => c.id === deletedId);
  if (idx >= 0) {
    return (
      sequenceWithDeleted.slice(idx + 1).find(predicate) ??
      sequenceWithDeleted.slice(0, idx).reverse().find(predicate)
    );
  }
  return sequenceWithDeleted.find(predicate);
}

/**
 * 删除当前激活会话时的智能焦点回退路由选择：
 * 1. 同一机器人的下一待关注（未读 / 运行中）或相邻最近活跃会话；
 * 2. 侧栏相邻机器人的活跃会话，或侧栏列表相邻活跃会话；
 * 3. 新建同机器人话题 `/channel/new?agent=<botId>`（若机器人仍可用），否则回退 `/`。
 */
export function pickFallbackChannelAfterDelete(
  input: PickFallbackChannelInput,
): DeleteFallbackRoute {
  const excluded = new Set<string>(input.excludedChannelIds);
  excluded.add(input.deletedChannelId);

  const ordered = sortPinnedFirstStable(input.channels ?? []);
  const deletedChannel = ordered.find((c) => c.id === input.deletedChannelId);
  const agentIds =
    deletedChannel && deletedChannel.agentIds.length > 0
      ? deletedChannel.agentIds
      : (input.deletedAgentIds ?? []);
  const primaryBotId = agentIds[0] ?? null;

  const isAvailable = (channel: ChannelSummary): boolean =>
    !excluded.has(channel.id) && channel.active !== false;

  // 1. 同一机器人的下一待关注 / 最近活跃会话（1:1 同机器人会话优先，同机器人参与的群聊次之）
  if (primaryBotId) {
    const sameBotDirectSeq = ordered.filter(
      (c) =>
        (c.id === input.deletedChannelId || isAvailable(c)) &&
        c.agentIds.length === 1 &&
        c.agentIds[0] === primaryBotId,
    );
    const sameBotDirectAvailable = sameBotDirectSeq.filter(isAvailable);

    if (sameBotDirectAvailable.length > 0) {
      const botAttention = input.attentionByBotId?.get(primaryBotId);
      if (
        botAttention &&
        botAttention.unread > 0 &&
        botAttention.unreadChannelId
      ) {
        const hit = sameBotDirectAvailable.find(
          (c) => c.id === botAttention.unreadChannelId,
        );
        if (hit) {
          return { to: "/channel/$channelId", params: { channelId: hit.id } };
        }
      }

      const needsAttention = pickAdjacentFromSequence(
        sameBotDirectSeq,
        input.deletedChannelId,
        (c) => isAvailable(c) && (hasUnseenActivity(c) || Boolean(c.busy)),
      );
      if (needsAttention) {
        return {
          to: "/channel/$channelId",
          params: { channelId: needsAttention.id },
        };
      }

      const adjacentSameBot = pickAdjacentFromSequence(
        sameBotDirectSeq,
        input.deletedChannelId,
        isAvailable,
      );
      if (adjacentSameBot) {
        return {
          to: "/channel/$channelId",
          params: { channelId: adjacentSameBot.id },
        };
      }
    }

    const sameBotGroupSeq = ordered.filter(
      (c) =>
        (c.id === input.deletedChannelId || isAvailable(c)) &&
        c.agentIds.includes(primaryBotId),
    );
    const adjacentGroup = pickAdjacentFromSequence(
      sameBotGroupSeq,
      input.deletedChannelId,
      isAvailable,
    );
    if (adjacentGroup) {
      return {
        to: "/channel/$channelId",
        params: { channelId: adjacentGroup.id },
      };
    }
  }

  // 2. 侧栏相邻活跃会话（优先按侧栏机器人排序找相邻伙伴的活跃会话，再按会话列表找相邻项）
  const availableChannels = ordered.filter(isAvailable);
  const orderedBotIds = input.orderedBotIds ?? [];
  if (orderedBotIds.length > 0 && availableChannels.length > 0) {
    const botIdx = primaryBotId ? orderedBotIds.indexOf(primaryBotId) : -1;
    const neighborBotOrder =
      botIdx >= 0
        ? [
            ...orderedBotIds.slice(botIdx + 1),
            ...orderedBotIds.slice(0, botIdx).reverse(),
          ]
        : [...orderedBotIds];

    const targets = botConversationTargetsFor(
      neighborBotOrder,
      availableChannels,
      input.attentionByBotId,
    );
    const availableIds = new Set(availableChannels.map((c) => c.id));
    for (const botId of neighborBotOrder) {
      const target = targets.get(botId);
      if (
        target &&
        !excluded.has(target.channelId) &&
        (availableIds.has(target.channelId) || target.channel !== undefined)
      ) {
        return {
          to: "/channel/$channelId",
          params: { channelId: target.channelId },
        };
      }
    }
  }

  const adjacentInRoster = pickAdjacentFromSequence(
    ordered,
    input.deletedChannelId,
    isAvailable,
  );
  if (adjacentInRoster) {
    return {
      to: "/channel/$channelId",
      params: { channelId: adjacentInRoster.id },
    };
  }

  // 3. 新建同机器人话题 `/channel/new?agent=<botId>` 或兜底 `/`
  const botStillValid =
    Boolean(primaryBotId) &&
    deletedChannel?.active !== false &&
    (!input.knownBotIds ||
      input.knownBotIds.size === 0 ||
      input.knownBotIds.has(primaryBotId));

  if (primaryBotId && botStillValid) {
    return {
      to: "/channel/new",
      search: { agent: primaryBotId },
    };
  }

  return { to: "/" };
}

/** 过滤乐观待删隐藏中的会话列表；无待删项时原样返回原数组引用，避免触发多余重渲染。 */
export function filterOptimisticDeletedChannels<T extends { id: string }>(
  channels: T[] | undefined,
  hiddenIds: ReadonlySet<string>,
): T[] | undefined {
  if (!channels || hiddenIds.size === 0) return channels;
  if (!channels.some((c) => hiddenIds.has(c.id))) return channels;
  return channels.filter((c) => !hiddenIds.has(c.id));
}

// ============================================================================
// 乐观撤销定时器与页面卸载 keepalive flush 管理
// ============================================================================

function scheduleUndoExpiration(
  toastId: number,
  durationMs: number,
  isCancelled: () => boolean,
  onExpire: () => void,
): () => void {
  let timerId: ReturnType<typeof setTimeout> | null = null;
  const hasMountedToaster = () =>
    typeof document !== "undefined" &&
    document.querySelector(".glass-toaster") !== null;

  const tick = () => {
    timerId = null;
    if (isCancelled()) return;
    if (toast.isOpen(toastId)) {
      if (hasMountedToaster()) {
        // `<Toaster />` 正在接管悬停/焦点/后台隐藏暂停，等待其自然 dismiss 后再提交。
        timerId = setTimeout(tick, 60);
        return;
      }
      toast.dismiss(toastId);
    }
    queueMicrotask(() => {
      if (!isCancelled()) {
        onExpire();
      }
    });
  };

  timerId = setTimeout(tick, durationMs);
  return () => {
    if (timerId !== null) {
      clearTimeout(timerId);
      timerId = null;
    }
  };
}

type PendingChannelDeleteEntry = {
  channelId: string;
  phase: "pending" | "committing" | "refreshing";
  toastId: number;
  undone: boolean;
  snapshot: ChannelSummary | undefined;
  pageIndex: number;
  anchorIds: readonly string[];
  cancelTimer: () => void;
  flushKeepalive: () => void;
};

type PendingScheduleDeleteEntry = {
  scheduleId: string;
  phase: "pending" | "committing" | "refreshing";
  toastId: number;
  undone: boolean;
  snapshot: ScheduleView;
  anchorIds: readonly string[];
  cancelTimer: () => void;
  flushKeepalive: () => void;
};

const pendingChannelEntries = new Map<string, PendingChannelDeleteEntry>();
let pendingChannelIdSnapshot: ReadonlySet<string> = EMPTY_ID_SET;
const channelStoreListeners = new Set<() => void>();

const pendingScheduleEntries = new Map<string, PendingScheduleDeleteEntry>();
let pendingScheduleIdSnapshot: ReadonlySet<string> = EMPTY_ID_SET;
const scheduleStoreListeners = new Set<() => void>();

let unloadListenersAttached = false;

function emitChannelStore(): void {
  pendingChannelIdSnapshot =
    pendingChannelEntries.size === 0
      ? EMPTY_ID_SET
      : new Set(pendingChannelEntries.keys());
  syncUnloadListeners();
  for (const listener of channelStoreListeners) listener();
}

function emitScheduleStore(): void {
  pendingScheduleIdSnapshot =
    pendingScheduleEntries.size === 0
      ? EMPTY_ID_SET
      : new Set(pendingScheduleEntries.keys());
  syncUnloadListeners();
  for (const listener of scheduleStoreListeners) listener();
}

/** 页面关闭/卸载（pagehide / beforeunload）时，对仍待提交的删除立即执行 keepalive 请求防漏删。 */
export function flushPendingDeletesOnUnload(): void {
  for (const entry of pendingChannelEntries.values()) {
    if (entry.phase === "pending" && !entry.undone) {
      entry.flushKeepalive();
    }
  }
  for (const entry of pendingScheduleEntries.values()) {
    if (entry.phase === "pending" && !entry.undone) {
      entry.flushKeepalive();
    }
  }
}

function syncUnloadListeners(): void {
  if (typeof window === "undefined") return;
  let hasPending = false;
  for (const entry of pendingChannelEntries.values()) {
    if (entry.phase === "pending" && !entry.undone) {
      hasPending = true;
      break;
    }
  }
  if (!hasPending) {
    for (const entry of pendingScheduleEntries.values()) {
      if (entry.phase === "pending" && !entry.undone) {
        hasPending = true;
        break;
      }
    }
  }

  if (hasPending && !unloadListenersAttached) {
    window.addEventListener("pagehide", flushPendingDeletesOnUnload);
    window.addEventListener("beforeunload", flushPendingDeletesOnUnload);
    unloadListenersAttached = true;
  } else if (!hasPending && unloadListenersAttached) {
    window.removeEventListener("pagehide", flushPendingDeletesOnUnload);
    window.removeEventListener("beforeunload", flushPendingDeletesOnUnload);
    unloadListenersAttached = false;
  }
}

function mergeAnchorOrder(
  currentIds: readonly string[],
  previousAnchors: readonly (readonly string[])[],
): string[] {
  const merged = [...currentIds];
  for (const anchorList of previousAnchors) {
    anchorList.forEach((id, idx) => {
      if (merged.includes(id)) return;
      const successor = anchorList
        .slice(idx + 1)
        .find((candidate) => merged.includes(candidate));
      const predecessor = anchorList
        .slice(0, idx)
        .reverse()
        .find((candidate) => merged.includes(candidate));
      const insertAt =
        successor !== undefined
          ? merged.indexOf(successor)
          : predecessor !== undefined
            ? merged.indexOf(predecessor) + 1
            : merged.length;
      merged.splice(insertAt, 0, id);
    });
  }
  return merged;
}

function removeChannelFromListCache(
  queryClient: QueryClient,
  channelId: string,
): void {
  queryClient.setQueryData(
    channelKeys.list(),
    (data: InfiniteData<ChannelPage> | undefined) => {
      if (!data) return data;
      let changed = false;
      const pages = data.pages.map((page) => {
        if (!page.channels.some((c) => c.id === channelId)) return page;
        changed = true;
        return {
          ...page,
          channels: page.channels.filter((c) => c.id !== channelId),
        };
      });
      return changed ? { ...data, pages } : data;
    },
  );
}

function restoreChannelToListCache(
  queryClient: QueryClient,
  entry: Pick<
    PendingChannelDeleteEntry,
    "channelId" | "snapshot" | "pageIndex" | "anchorIds"
  >,
): void {
  const snapshot = entry.snapshot;
  if (!snapshot) return;

  queryClient.setQueryData(
    channelKeys.list(),
    (data: InfiniteData<ChannelPage> | undefined) => {
      if (!data || data.pages.length === 0) return data;

      // 若后台重拉已使该会话存在于某页，仅确保其原固定属性一致，不重复插入。
      const existingPageIndex = data.pages.findIndex((p) =>
        p.channels.some((c) => c.id === entry.channelId),
      );
      if (existingPageIndex >= 0) {
        const page = data.pages[existingPageIndex] as ChannelPage;
        const rowIdx = page.channels.findIndex((c) => c.id === entry.channelId);
        const existing = page.channels[rowIdx];
        if (!existing || existing.pinned === snapshot.pinned) return data;
        const nextChannels = page.channels.slice();
        nextChannels[rowIdx] = { ...existing, pinned: snapshot.pinned };
        const nextPages = data.pages.slice();
        nextPages[existingPageIndex] = { ...page, channels: nextChannels };
        return { ...data, pages: nextPages };
      }

      const targetPageIndex = Math.min(
        Math.max(0, entry.pageIndex),
        data.pages.length - 1,
      );
      const page = data.pages[targetPageIndex] as ChannelPage;
      const rows = page.channels;

      // 计算固定分区合法边界：置顶会话恢复在置顶区，非置顶会话恢复在非置顶区。
      const firstUnpinned = rows.findIndex((c) => !c.pinned);
      const partitionEnd = firstUnpinned === -1 ? rows.length : firstUnpinned;
      const minBound = snapshot.pinned ? 0 : partitionEnd;
      const maxBound = snapshot.pinned ? partitionEnd : rows.length;

      const indexById = new Map<string, number>();
      for (let i = minBound; i < maxBound; i++) {
        const row = rows[i];
        if (row) indexById.set(row.id, i);
      }

      let insertAt: number | undefined;
      const anchorPos = entry.anchorIds.indexOf(entry.channelId);
      if (anchorPos >= 0) {
        const successor = entry.anchorIds
          .slice(anchorPos + 1)
          .find((id) => indexById.has(id));
        if (successor !== undefined) {
          insertAt = indexById.get(successor);
        } else {
          const predecessor = entry.anchorIds
            .slice(0, anchorPos)
            .reverse()
            .find((id) => indexById.has(id));
          if (predecessor !== undefined) {
            const predIdx = indexById.get(predecessor);
            if (predIdx !== undefined) insertAt = predIdx + 1;
          }
        }
      }

      if (insertAt === undefined) {
        const snapTime = snapshot.lastMessageAt ?? snapshot.createdAt;
        insertAt = maxBound;
        for (let i = minBound; i < maxBound; i++) {
          const row = rows[i];
          if (!row) continue;
          const rowTime = row.lastMessageAt ?? row.createdAt;
          if (snapTime >= rowTime) {
            insertAt = i;
            break;
          }
        }
      }

      const nextChannels = rows.slice();
      nextChannels.splice(insertAt, 0, snapshot);
      const nextPages = data.pages.slice();
      nextPages[targetPageIndex] = { ...page, channels: nextChannels };
      return { ...data, pages: nextPages };
    },
  );
}

// ============================================================================
// 会话 8 秒乐观删除公开 API
// ============================================================================

const subscribeChannelDeletes = (listener: () => void) => {
  channelStoreListeners.add(listener);
  return () => {
    channelStoreListeners.delete(listener);
  };
};

export function getOptimisticDeletedChannelIds(): ReadonlySet<string> {
  return pendingChannelIdSnapshot;
}

export function useOptimisticDeletedChannelIds(): ReadonlySet<string> {
  return useSyncExternalStore(
    subscribeChannelDeletes,
    getOptimisticDeletedChannelIds,
    () => EMPTY_ID_SET,
  );
}

export type StageOptimisticChannelDeleteOptions = {
  channelId: string;
  queryClient: QueryClient;
  toastText?: string;
  durationMs?: number;
  commitDelete?: (
    channelId: string,
    options?: { keepalive?: boolean },
  ) => Promise<void>;
  onUndo?: () => void;
  onError?: (error: unknown) => void;
};

async function defaultCommitChannelDelete(
  channelId: string,
  options?: { keepalive?: boolean },
): Promise<void> {
  const path = `/api/channels/${encodeURIComponent(channelId)}`;
  if (options?.keepalive) {
    await tryClient(path, {
      method: "DELETE",
      keepalive: true,
      timeoutMs: 0,
    });
    return;
  }
  await client(path, {
    method: "DELETE",
    fallback: "无法删除此会话",
  });
}

export function stageOptimisticChannelDelete(
  options: StageOptimisticChannelDeleteOptions,
): { undo: () => void; toastId: number } | null {
  const { channelId, queryClient } = options;
  if (!channelId || pendingChannelEntries.has(channelId)) return null;

  const listCache = queryClient.getQueryData<InfiniteData<ChannelPage>>(
    channelKeys.list(),
  );
  let snapshot: ChannelSummary | undefined;
  let pageIndex = 0;
  const currentIds: string[] = [];

  if (listCache) {
    listCache.pages.forEach((page, pIdx) => {
      for (const row of page.channels) {
        currentIds.push(row.id);
        if (row.id === channelId) {
          snapshot = row;
          pageIndex = pIdx;
        }
      }
    });
  }

  const existingAnchors = [...pendingChannelEntries.values()].map(
    (e) => e.anchorIds,
  );
  const anchorIds = mergeAnchorOrder(currentIds, existingAnchors);
  const commitFn = options.commitDelete ?? defaultCommitChannelDelete;
  const durationMs = resolveUndoDuration(options.durationMs);

  const entry: PendingChannelDeleteEntry = {
    channelId,
    phase: "pending",
    toastId: 0,
    undone: false,
    snapshot,
    pageIndex,
    anchorIds,
    cancelTimer: () => {},
    flushKeepalive: () => {
      if (entry.undone || entry.phase !== "pending") return;
      entry.phase = "committing";
      entry.cancelTimer();
      toast.dismiss(entry.toastId);
      syncUnloadListeners();
      void commitFn(channelId, { keepalive: true }).catch(() => undefined);
    },
  };

  const handleUndo = () => {
    const live = pendingChannelEntries.get(channelId);
    if (!live || live !== entry || live.phase !== "pending" || live.undone) {
      return;
    }
    live.undone = true;
    live.cancelTimer();
    pendingChannelEntries.delete(channelId);
    restoreChannelToListCache(queryClient, live);
    emitChannelStore();
    options.onUndo?.();
  };

  const commitNow = async () => {
    const live = pendingChannelEntries.get(channelId);
    if (!live || live !== entry || live.phase !== "pending" || live.undone) {
      return;
    }
    live.phase = "committing";
    syncUnloadListeners();

    try {
      await commitFn(channelId);
      if (pendingChannelEntries.get(channelId) !== live) return;
      live.phase = "refreshing";
      markChannelDeleted(channelId);
      removeChannelFromListCache(queryClient, channelId);
      await queryClient
        .invalidateQueries({ queryKey: channelKeys.list() })
        .catch(() => undefined);
      if (pendingChannelEntries.get(channelId) === live) {
        pendingChannelEntries.delete(channelId);
        emitChannelStore();
      }
    } catch (error) {
      if (pendingChannelEntries.get(channelId) === live) {
        pendingChannelEntries.delete(channelId);
        restoreChannelToListCache(queryClient, live);
        emitChannelStore();
      }
      void queryClient.invalidateQueries({ queryKey: channelKeys.list() });
      const message =
        error instanceof Error && error.message.trim()
          ? error.message
          : "无法删除此会话";
      toast.error(message);
      options.onError?.(error);
    }
  };

  pendingChannelEntries.set(channelId, entry);
  removeChannelFromListCache(queryClient, channelId);
  emitChannelStore();

  const toastId = toast.undo(
    options.toastText ?? "已删除对话",
    handleUndo,
    durationMs,
  );
  entry.toastId = toastId;
  entry.cancelTimer = scheduleUndoExpiration(
    toastId,
    durationMs,
    () =>
      entry.undone ||
      entry.phase !== "pending" ||
      pendingChannelEntries.get(channelId) !== entry,
    () => {
      void commitNow();
    },
  );

  return { undo: handleUndo, toastId };
}

// ============================================================================
// 定时任务 8 秒乐观删除公开 API（供 settings/schedules.tsx 复用）
// ============================================================================

const subscribeScheduleDeletes = (listener: () => void) => {
  scheduleStoreListeners.add(listener);
  return () => {
    scheduleStoreListeners.delete(listener);
  };
};

export function getOptimisticDeletedScheduleIds(): ReadonlySet<string> {
  return pendingScheduleIdSnapshot;
}

export function useOptimisticDeletedScheduleIds(): ReadonlySet<string> {
  return useSyncExternalStore(
    subscribeScheduleDeletes,
    getOptimisticDeletedScheduleIds,
    () => EMPTY_ID_SET,
  );
}

export type StageOptimisticScheduleDeleteOptions = {
  schedule: ScheduleView;
  queryClient: QueryClient;
  toastText?: string;
  durationMs?: number;
  commitDelete?: (
    scheduleId: string,
    options?: { keepalive?: boolean },
  ) => Promise<void>;
  onUndo?: () => void;
  onError?: (error: unknown) => void;
};

async function defaultCommitScheduleDelete(
  scheduleId: string,
  options?: { keepalive?: boolean },
): Promise<void> {
  if (options?.keepalive) {
    await tryClient(`/api/schedules/${encodeURIComponent(scheduleId)}`, {
      method: "DELETE",
      keepalive: true,
      timeoutMs: 0,
    });
    return;
  }
  await deleteSchedule(scheduleId);
}

function restoreScheduleToCache(
  queryClient: QueryClient,
  entry: Pick<
    PendingScheduleDeleteEntry,
    "scheduleId" | "snapshot" | "anchorIds"
  >,
): void {
  queryClient.setQueryData(
    scheduleKeys.all,
    (items: ScheduleView[] | undefined) => {
      if (!items) return items;
      if (items.some((s) => s.id === entry.scheduleId)) return items;

      const indexById = new Map<string, number>();
      items.forEach((item, idx) => {
        indexById.set(item.id, idx);
      });

      let insertAt = items.length;
      const anchorPos = entry.anchorIds.indexOf(entry.scheduleId);
      if (anchorPos >= 0) {
        const successor = entry.anchorIds
          .slice(anchorPos + 1)
          .find((id) => indexById.has(id));
        if (successor !== undefined) {
          insertAt = indexById.get(successor) ?? items.length;
        } else {
          const predecessor = entry.anchorIds
            .slice(0, anchorPos)
            .reverse()
            .find((id) => indexById.has(id));
          if (predecessor !== undefined) {
            const predIdx = indexById.get(predecessor);
            if (predIdx !== undefined) insertAt = predIdx + 1;
          }
        }
      }

      const next = items.slice();
      next.splice(insertAt, 0, entry.snapshot);
      return next;
    },
  );
}

export function stageOptimisticScheduleDelete(
  options: StageOptimisticScheduleDeleteOptions,
): { undo: () => void; toastId: number } | null {
  const { schedule, queryClient } = options;
  const scheduleId = schedule.id;
  if (!scheduleId || pendingScheduleEntries.has(scheduleId)) return null;

  const cachedList =
    queryClient.getQueryData<ScheduleView[]>(scheduleKeys.all) ?? [];
  const currentIds = cachedList.map((s) => s.id);
  const existingAnchors = [...pendingScheduleEntries.values()].map(
    (e) => e.anchorIds,
  );
  const anchorIds = mergeAnchorOrder(currentIds, existingAnchors);
  const commitFn = options.commitDelete ?? defaultCommitScheduleDelete;
  const durationMs = resolveUndoDuration(options.durationMs);

  const entry: PendingScheduleDeleteEntry = {
    scheduleId,
    phase: "pending",
    toastId: 0,
    undone: false,
    snapshot: schedule,
    anchorIds,
    cancelTimer: () => {},
    flushKeepalive: () => {
      if (entry.undone || entry.phase !== "pending") return;
      entry.phase = "committing";
      entry.cancelTimer();
      toast.dismiss(entry.toastId);
      syncUnloadListeners();
      void commitFn(scheduleId, { keepalive: true }).catch(() => undefined);
    },
  };

  const handleUndo = () => {
    const live = pendingScheduleEntries.get(scheduleId);
    if (!live || live !== entry || live.phase !== "pending" || live.undone) {
      return;
    }
    live.undone = true;
    live.cancelTimer();
    pendingScheduleEntries.delete(scheduleId);
    restoreScheduleToCache(queryClient, live);
    emitScheduleStore();
    options.onUndo?.();
  };

  const commitNow = async () => {
    const live = pendingScheduleEntries.get(scheduleId);
    if (!live || live !== entry || live.phase !== "pending" || live.undone) {
      return;
    }
    live.phase = "committing";
    syncUnloadListeners();

    try {
      await commitFn(scheduleId);
      if (pendingScheduleEntries.get(scheduleId) !== live) return;
      live.phase = "refreshing";
      queryClient.setQueryData(
        scheduleKeys.all,
        (items: ScheduleView[] | undefined) =>
          items ? items.filter((s) => s.id !== scheduleId) : items,
      );
      await queryClient
        .invalidateQueries({ queryKey: scheduleKeys.all })
        .catch(() => undefined);
      if (pendingScheduleEntries.get(scheduleId) === live) {
        pendingScheduleEntries.delete(scheduleId);
        emitScheduleStore();
      }
    } catch (error) {
      if (pendingScheduleEntries.get(scheduleId) === live) {
        pendingScheduleEntries.delete(scheduleId);
        restoreScheduleToCache(queryClient, live);
        emitScheduleStore();
      }
      const message =
        error instanceof Error && error.message.trim()
          ? error.message
          : "删除失败";
      toast.error(message);
      options.onError?.(error);
    }
  };

  pendingScheduleEntries.set(scheduleId, entry);
  emitScheduleStore();

  const toastId = toast.undo(
    options.toastText ?? `已删除定时任务「${schedule.title}」`,
    handleUndo,
    durationMs,
  );
  entry.toastId = toastId;
  entry.cancelTimer = scheduleUndoExpiration(
    toastId,
    durationMs,
    () =>
      entry.undone ||
      entry.phase !== "pending" ||
      pendingScheduleEntries.get(scheduleId) !== entry,
    () => {
      void commitNow();
    },
  );

  return { undo: handleUndo, toastId };
}

/** 仅测试使用：清理所有待提交乐观删除状态、定时器与监听器。 */
export function resetOptimisticDeletesForTest(): void {
  for (const entry of pendingChannelEntries.values()) {
    entry.cancelTimer();
  }
  for (const entry of pendingScheduleEntries.values()) {
    entry.cancelTimer();
  }
  pendingChannelEntries.clear();
  pendingScheduleEntries.clear();
  undoDurationOverrideForTest = null;
  sidebarOrderSnapshot = { orderedBotIds: [] };
  emitChannelStore();
  emitScheduleStore();
}

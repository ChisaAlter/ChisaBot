import {
  type QueryClient,
  useIsMutating,
  useQueryClient,
} from "@tanstack/react-query";
import { useSyncExternalStore } from "react";
import { agentCoreKeys } from "./queries";

type PendingBotCoreSave = {
  seq: number;
  settled: Promise<{ ok: true } | { ok: false; error: unknown }>;
};

type BotCoreSaveTrackerState = {
  latestSeq: number;
  pendingSaves: Set<PendingBotCoreSave>;
  activeAdmissions: number;
  lastFailure: { seq: number; error: unknown } | null;
};

export type BotCoreAdmissionHandle = {
  /** 本次发送/重发/新会话接纳开始时的全局核心写入代次。 */
  readonly seq: number;
  /** 释放本次接纳租约（幂等）；最后一个相关接纳结束且无在途写入时立即回收失败记录与追踪条目。 */
  release: () => void;
};

type PendingSeedCoreAdmission = {
  text: string;
  admission: BotCoreAdmissionHandle;
};

let globalBotCoreSaveSeq = 0;

const botCoreSaveTrackers = new WeakMap<
  QueryClient,
  Map<string, BotCoreSaveTrackerState>
>();
const pendingSeedCoreAdmissions = new WeakMap<
  QueryClient,
  Map<string, PendingSeedCoreAdmission>
>();
const pendingBotCoreListeners = new Set<() => void>();

function subscribeBotCoreSave(listener: () => void): () => void {
  pendingBotCoreListeners.add(listener);
  return () => {
    pendingBotCoreListeners.delete(listener);
  };
}

function emitBotCoreSaveChange(): void {
  for (const listener of pendingBotCoreListeners) {
    listener();
  }
}

export function botCoreSaveMutationKey(agentId: string) {
  return agentCoreKeys.botMutation(agentId);
}

/** 读取当前全局核心写入代次，用于捕获发送/重发接纳窗口内新发生的核心切换失败。 */
export function getBotCoreSaveSeq(): number {
  return globalBotCoreSaveSeq;
}

function pruneBotCoreTrackerIfIdle(
  queryClient: QueryClient,
  agentId: string,
): void {
  const byAgent = botCoreSaveTrackers.get(queryClient);
  const state = byAgent?.get(agentId);
  if (!state) return;
  if (state.pendingSaves.size === 0 && state.activeAdmissions === 0) {
    state.lastFailure = null;
    byAgent?.delete(agentId);
  }
}

/**
 * 为一次发送、重发或新会话创建开启核心写入接纳租约。
 * 失败记录仅在存在仍可能读取它的活动接纳期间保留，最后一个相关操作释放租约后立即回收。
 */
export function beginBotCoreAdmission(
  queryClient: QueryClient,
  agentId: string,
): BotCoreAdmissionHandle {
  const seq = globalBotCoreSaveSeq;
  if (!agentId) {
    return { seq, release: () => {} };
  }
  let byAgent = botCoreSaveTrackers.get(queryClient);
  if (!byAgent) {
    byAgent = new Map();
    botCoreSaveTrackers.set(queryClient, byAgent);
  }
  let state = byAgent.get(agentId);
  if (!state) {
    state = {
      latestSeq: seq,
      pendingSaves: new Set(),
      activeAdmissions: 0,
      lastFailure: null,
    };
    byAgent.set(agentId, state);
  }
  state.activeAdmissions += 1;

  let released = false;
  return {
    seq,
    release: () => {
      if (released) return;
      released = true;
      const currentState = botCoreSaveTrackers.get(queryClient)?.get(agentId);
      if (currentState) {
        currentState.activeAdmissions = Math.max(
          0,
          currentState.activeAdmissions - 1,
        );
      }
      pruneBotCoreTrackerIfIdle(queryClient, agentId);
    },
  };
}

/** 将 `/channel/new` 建会话前建立的接纳租约移交给新挂载的 `ChannelChat` 首条消息消费。 */
export function stashSeedBotCoreAdmission(
  queryClient: QueryClient,
  agentId: string,
  text: string,
  admission: BotCoreAdmissionHandle,
): void {
  if (!agentId) {
    admission.release();
    return;
  }
  let byAgent = pendingSeedCoreAdmissions.get(queryClient);
  if (!byAgent) {
    byAgent = new Map();
    pendingSeedCoreAdmissions.set(queryClient, byAgent);
  }
  const previous = byAgent.get(agentId);
  if (previous) {
    previous.admission.release();
  }
  byAgent.set(agentId, { text: text.trim(), admission });
}

/** 取出并消费由 `/channel/new` 移交给 `ChannelChat` 首条消息的接纳租约。 */
export function takeSeedBotCoreAdmission(
  queryClient: QueryClient,
  agentId: string,
  text: string,
): BotCoreAdmissionHandle | null {
  if (!agentId) return null;
  const byAgent = pendingSeedCoreAdmissions.get(queryClient);
  const entry = byAgent?.get(agentId);
  if (!entry || entry.text !== text.trim()) return null;
  byAgent?.delete(agentId);
  return entry.admission;
}

/** 仅供单测核验空闲回收：返回当前 `QueryClient` 下仍驻留的 Bot 核心写入追踪条目数。 */
export function getTrackedBotCoreEntryCountForTest(
  queryClient: QueryClient,
): number {
  return botCoreSaveTrackers.get(queryClient)?.size ?? 0;
}

function hasTrackedBotCoreSave(
  queryClient: QueryClient,
  agentId: string,
): boolean {
  if (!agentId) return false;
  return (
    (botCoreSaveTrackers.get(queryClient)?.get(agentId)?.pendingSaves.size ??
      0) > 0
  );
}

function formatBotCoreSaveFailure(error: unknown): Error {
  const detail =
    error instanceof Error && error.message
      ? error.message
      : "切换核心引擎失败，请重试。";
  return new Error(`核心引擎切换未完成：${detail}`);
}

/**
 * 登记一次按 Bot 的核心引擎保存请求，使聊天发送与重发入口能够实时感知、等待写入落盘，
 * 并在活动接纳窗口内保留失败结果；所有相关操作结束且无在途写入后立即回收条目与错误对象。
 */
export function trackBotCoreSave<T>(
  queryClient: QueryClient,
  agentId: string,
  promise: Promise<T>,
): Promise<T> {
  if (!agentId) return promise;
  let byAgent = botCoreSaveTrackers.get(queryClient);
  if (!byAgent) {
    byAgent = new Map();
    botCoreSaveTrackers.set(queryClient, byAgent);
  }
  let state = byAgent.get(agentId);
  if (!state) {
    state = {
      latestSeq: 0,
      pendingSaves: new Set(),
      activeAdmissions: 0,
      lastFailure: null,
    };
    byAgent.set(agentId, state);
  }
  const seq = ++globalBotCoreSaveSeq;
  state.latestSeq = seq;
  state.lastFailure = null;

  const entry: PendingBotCoreSave = {
    seq,
    settled: promise.then(
      () => ({ ok: true as const }),
      (error: unknown) => ({ ok: false as const, error }),
    ),
  };
  state.pendingSaves.add(entry);
  emitBotCoreSaveChange();

  void entry.settled.then((result) => {
    const currentState = botCoreSaveTrackers.get(queryClient)?.get(agentId);
    if (currentState) {
      currentState.pendingSaves.delete(entry);
      if (!result.ok && currentState.latestSeq === seq) {
        // 仅当存在仍可能读取该结果的活动发送/重发接纳时保留失败记录；无活动接纳则立即回收。
        currentState.lastFailure =
          currentState.activeAdmissions > 0
            ? { seq, error: result.error }
            : null;
      } else if (result.ok && currentState.latestSeq === seq) {
        currentState.lastFailure = null;
      }
      pruneBotCoreTrackerIfIdle(queryClient, agentId);
    }
    emitBotCoreSaveChange();
  });

  return promise;
}

/** 当前 Bot 是否有在途的核心引擎切换写入（同时感知同步登记与 TanStack Query mutation 缓存）。 */
export function useBotCoreSaving(agentId: string): boolean {
  const queryClient = useQueryClient();
  const tracked = useSyncExternalStore(
    subscribeBotCoreSave,
    () => hasTrackedBotCoreSave(queryClient, agentId),
    () => false,
  );
  const mutating =
    useIsMutating({
      mutationKey: botCoreSaveMutationKey(agentId),
    }) > 0;
  return Boolean(agentId) && (tracked || mutating);
}

/**
 * 若当前 Bot 有在途核心引擎写入，等待其落盘成功后再放行发送/重发；
 * 若在途切换失败，或自 `sinceSeq`（本次接纳开始代次）之后发生了核心切换失败，
 * 遵循 fail-closed 直接抛错阻断本轮发送，避免悄悄按旧核心发出。
 */
export async function waitForBotCoreSave(
  queryClient: QueryClient,
  agentId: string,
  options?: { sinceSeq?: number },
): Promise<void> {
  if (!agentId) return;
  while (true) {
    const state = botCoreSaveTrackers.get(queryClient)?.get(agentId);
    if (!state || state.pendingSaves.size === 0) break;
    const snapshot = [...state.pendingSaves];
    const settled = await Promise.all(
      snapshot.map(async (entry) => ({
        seq: entry.seq,
        result: await entry.settled,
      })),
    );
    const currentLatestSeq =
      botCoreSaveTrackers.get(queryClient)?.get(agentId)?.latestSeq ??
      state.latestSeq;
    const latestFailed = settled.find(
      (item) => item.seq === currentLatestSeq && !item.result.ok,
    );
    if (latestFailed && !latestFailed.result.ok) {
      throw formatBotCoreSaveFailure(latestFailed.result.error);
    }
  }
  const latestState = botCoreSaveTrackers.get(queryClient)?.get(agentId);
  if (
    options?.sinceSeq !== undefined &&
    latestState?.lastFailure &&
    latestState.lastFailure.seq > options.sinceSeq
  ) {
    throw formatBotCoreSaveFailure(latestState.lastFailure.error);
  }
  if (
    queryClient.isMutating({
      mutationKey: botCoreSaveMutationKey(agentId),
    }) > 0
  ) {
    throw new Error("核心引擎正在切换，请稍后发送。");
  }
}

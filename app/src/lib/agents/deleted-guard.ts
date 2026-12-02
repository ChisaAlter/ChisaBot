import { useSyncExternalStore } from "react";

const deletedBots = new Set<string>();
const deletedChannels = new Set<string>();
const listeners = new Set<() => void>();
const agentSessionAborters = new Set<(agentId: string) => void>();

let boundDocument: Document | null =
  typeof document !== "undefined" ? document : null;

function ensureSameDocumentEpoch() {
  const current = typeof document !== "undefined" ? document : null;
  if (current === boundDocument) return;
  boundDocument = current;
  deletedBots.clear();
  deletedChannels.clear();
}

function notify() {
  for (const listener of listeners) listener();
}

/**
 * 标记机器人及其 1:1 对话频道已进入删除态。
 * 供查询选项、控制轮询、SSE/长连接与 KeepAlive 页面统一拦截并阻止已删 Bot 产生 404 重试风暴。
 */
export function markBotDeleted(
  botId: string,
  channelIds: readonly string[] = [],
): void {
  ensureSameDocumentEpoch();
  let changed = false;
  if (botId && !deletedBots.has(botId)) {
    deletedBots.add(botId);
    changed = true;
  }
  for (const channelId of channelIds) {
    if (channelId && !deletedChannels.has(channelId)) {
      deletedChannels.add(channelId);
      changed = true;
    }
  }
  if (changed) notify();
}

/** 在重建 / 重装同名机器人时解除删除态拦截。 */
export function unmarkBotDeleted(botId: string): void {
  ensureSameDocumentEpoch();
  if (!botId || !deletedBots.delete(botId)) return;
  notify();
}

/** 标记单个频道已删除（例如多端同步广播 channel deleted）。 */
export function markChannelDeleted(channelId: string): void {
  ensureSameDocumentEpoch();
  if (!channelId || deletedChannels.has(channelId)) return;
  deletedChannels.add(channelId);
  notify();
}

export function isBotDeleted(botId: string | null | undefined): boolean {
  ensureSameDocumentEpoch();
  return Boolean(botId && deletedBots.has(botId));
}

export function isChannelDeleted(
  channelId: string | null | undefined,
): boolean {
  ensureSameDocumentEpoch();
  return Boolean(channelId && deletedChannels.has(channelId));
}

export function subscribeDeletedEntities(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useIsBotDeleted(botId: string | null | undefined): boolean {
  return useSyncExternalStore(
    subscribeDeletedEntities,
    () => isBotDeleted(botId),
    () => false,
  );
}

export function useIsChannelOrBotDeleted(
  channelId: string | null | undefined,
  botId: string | null | undefined,
): boolean {
  return useSyncExternalStore(
    subscribeDeletedEntities,
    () => isChannelDeleted(channelId) || isBotDeleted(botId),
    () => false,
  );
}

export function registerAgentSessionAborter(
  aborter: (agentId: string) => void,
): () => void {
  agentSessionAborters.add(aborter);
  return () => {
    agentSessionAborters.delete(aborter);
  };
}

export function abortRegisteredAgentSessions(agentId: string): void {
  if (!agentId) return;
  for (const abort of agentSessionAborters) {
    abort(agentId);
  }
}

export function resetDeletedGuardForTests(): void {
  deletedBots.clear();
  deletedChannels.clear();
  boundDocument = typeof document !== "undefined" ? document : null;
  notify();
}

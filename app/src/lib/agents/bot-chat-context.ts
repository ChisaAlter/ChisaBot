import { useSyncExternalStore } from "react";

/**
 * The open chat's Bot controls, published by the chat page and read by that Bot's row in the left
 * roster (DESIGN v4.1 §W5: the chat column has no header; the Bot's ⋯ and computer indicator live
 * in its own sidebar row). The page keeps the state (URL flags, thread); the row only calls back.
 */
export type BotChatContext = {
  agentId: string;
  /** Shown when the Bot is not on the roster (a hidden Bot such as the browser Bot). */
  fallbackName?: string;
  settingsOpen: boolean;
  /** 显式打开的浏览器视图。无节点时只展示已保存的操作记录。 */
  computerOpen: boolean;
  /** The computer asks for the person (takeover, secret, interrupted run). */
  needsYou: boolean;
  /** Already on an empty topic: 新话题 has nothing to clear. */
  freshTopic: boolean;
  canSettings: boolean;
  /** 允许显示实时画面和工作区入口。 */
  canComputer: boolean;
  canNewTopic: boolean;
  /** 「历史对话」（DESIGN.md §42.6）：只有正在打开的机器人对话页登记了才有。 */
  canHistory?: boolean;
  openHistory?: () => void;
  /** 「导出与分享」：在 1:1 机器人「⋯」菜单中打开导出文件与只读快照弹窗。 */
  canExportShare?: boolean;
  /** 当前会话尚无消息或为未发送草稿时禁用导出与分享。 */
  exportShareDisabled?: boolean;
  openExportShare?: () => void;
  toggleSettings: () => void;
  toggleComputer: () => void;
  newTopic: () => void;
};

let current: BotChatContext | null = null;
const listeners = new Set<() => void>();

function emit() {
  for (const listener of listeners) listener();
}

export function publishBotChat(context: BotChatContext): () => void {
  current = context;
  emit();
  return () => {
    // A newer page may already have published; only clear our own entry.
    if (current === context) {
      current = null;
      emit();
    }
  };
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The open chat's controls, whichever Bot they belong to. */
export function useCurrentBotChat(): BotChatContext | null {
  return useSyncExternalStore(
    subscribe,
    () => current,
    () => null,
  );
}

/** The open chat's controls when they belong to this Bot, else null. */
export function useBotChat(agentId: string): BotChatContext | null {
  const context = useSyncExternalStore(
    subscribe,
    () => current,
    () => null,
  );
  return context && context.agentId === agentId ? context : null;
}

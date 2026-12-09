import { useSyncExternalStore } from "react";
import {
  readStoredPreference,
  writeStoredPreference,
} from "../preference-storage";

/**
 * 是否在 AI 回复气泡顶部显示思考过程与耗时（默认关闭以保持回复简洁）。
 *
 * - 持久化于浏览器 `localStorage`（键 `chisabot.show-thinking`），跨标签页经 `storage` 事件实时同步。
 * - 关闭时：纯思考回合在等待首字期间仅在气泡内显示极简三跳点，正文输出后零过程头；
 *   开启时：在同一 AI 气泡内顶部展示可原地展开的思考过程与耗时。
 */
export const SHOW_THINKING_STORAGE_KEY = "chisabot.show-thinking";

let showThinkingState: boolean | null = null;
const listeners = new Set<() => void>();

function parseStoredFlag(raw: string | null): boolean {
  return raw === "1" || raw === "on" || raw === "true";
}

function readShowThinking(): boolean {
  if (showThinkingState === null) {
    showThinkingState = parseStoredFlag(
      readStoredPreference(SHOW_THINKING_STORAGE_KEY),
    );
  }
  return showThinkingState;
}

export function getShowThinking(): boolean {
  return readShowThinking();
}

export function subscribeShowThinking(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useShowThinking(): boolean {
  return useSyncExternalStore(
    subscribeShowThinking,
    getShowThinking,
    () => false,
  );
}

export function setShowThinking(enabled: boolean): void {
  if (readShowThinking() === enabled) return;
  showThinkingState = enabled;
  writeStoredPreference(SHOW_THINKING_STORAGE_KEY, enabled ? "1" : "0");
  for (const listener of listeners) listener();
}

/** 跨标签页同步：仅在外部标签页变更 storage 时触发，避免循环写回。 */
export function syncShowThinkingFromStorage(key: string | null): void {
  if (key !== null && key !== SHOW_THINKING_STORAGE_KEY) return;
  const next = parseStoredFlag(
    readStoredPreference(SHOW_THINKING_STORAGE_KEY),
  );
  if (showThinkingState === next) return;
  showThinkingState = next;
  for (const listener of listeners) listener();
}

let storageListenerInstalled = false;

export function installShowThinking(): void {
  readShowThinking();
  if (typeof window !== "undefined" && !storageListenerInstalled) {
    storageListenerInstalled = true;
    window.addEventListener("storage", (event) => {
      if (event.storageArea && event.storageArea !== window.localStorage) {
        return;
      }
      syncShowThinkingFromStorage(event.key);
    });
  }
}

/** 仅供单元测试重置内存缓存与持久化存储。 */
export function resetShowThinkingForTest(): void {
  showThinkingState = null;
  try {
    if (typeof window !== "undefined") {
      window.localStorage.removeItem(SHOW_THINKING_STORAGE_KEY);
    }
  } catch {
    // 忽略测试环境存储受限
  }
  for (const listener of listeners) listener();
}

import { useSyncExternalStore } from "react";
import {
  readStoredPreference,
  writeStoredPreference,
} from "../preference-storage";

/**
 * 是否启用无需 Ctrl / Alt 修饰键的单字符快捷键（默认开启以保持既有键盘操作习惯）。
 *
 * - 持久化于浏览器 `localStorage`（键 `chisabot.single-key-shortcuts`），跨标签页经 `storage` 事件实时同步。
 * - 关闭后禁用 `Shift+N`、`Shift+T` 以及看图灯箱缩放键 `+`、`=`、`-`、`0`，避免语音输入或误触触发操作
 *   （满足 WCAG 2.2 SC 2.1.4 / Technique G217）。
 */
export const SINGLE_KEY_SHORTCUTS_STORAGE_KEY = "chisabot.single-key-shortcuts";

let singleKeyShortcutsState: boolean | null = null;
const listeners = new Set<() => void>();
// 以 document（退化时以 window）区分宿主窗口生命周期，防止单进程测试重建 Happy DOM 后旧 listener 失效。
const storageListenerTargets = new WeakSet<object>();

function parseStoredFlag(raw: string | null): boolean {
  if (raw === null) return true;
  if (raw === "0" || raw === "off" || raw === "false") return false;
  return true;
}

function readSingleKeyShortcutsEnabled(): boolean {
  if (singleKeyShortcutsState === null) {
    singleKeyShortcutsState = parseStoredFlag(
      readStoredPreference(SINGLE_KEY_SHORTCUTS_STORAGE_KEY),
    );
  }
  return singleKeyShortcutsState;
}

function ensureStorageListener(): void {
  if (typeof window === "undefined") return;
  const target: object = window.document ?? window;
  if (storageListenerTargets.has(target)) return;
  storageListenerTargets.add(target);
  window.addEventListener("storage", (event) => {
    if (event.storageArea && event.storageArea !== window.localStorage) {
      return;
    }
    syncSingleKeyShortcutsFromStorage(event.key);
  });
}

export function getSingleKeyShortcutsEnabled(): boolean {
  return readSingleKeyShortcutsEnabled();
}

export function subscribeSingleKeyShortcuts(listener: () => void): () => void {
  ensureStorageListener();
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useSingleKeyShortcutsEnabled(): boolean {
  return useSyncExternalStore(
    subscribeSingleKeyShortcuts,
    getSingleKeyShortcutsEnabled,
    () => true,
  );
}

export function setSingleKeyShortcutsEnabled(enabled: boolean): void {
  if (readSingleKeyShortcutsEnabled() === enabled) return;
  singleKeyShortcutsState = enabled;
  writeStoredPreference(SINGLE_KEY_SHORTCUTS_STORAGE_KEY, enabled ? "1" : "0");
  for (const listener of listeners) listener();
}

/** 跨标签页同步：仅在外部标签页变更 storage 时触发，避免循环写回。 */
export function syncSingleKeyShortcutsFromStorage(key: string | null): void {
  if (key !== null && key !== SINGLE_KEY_SHORTCUTS_STORAGE_KEY) return;
  const next = parseStoredFlag(
    readStoredPreference(SINGLE_KEY_SHORTCUTS_STORAGE_KEY),
  );
  if (singleKeyShortcutsState === next) return;
  singleKeyShortcutsState = next;
  for (const listener of listeners) listener();
}

export function installSingleKeyShortcutsPreference(): void {
  readSingleKeyShortcutsEnabled();
  ensureStorageListener();
}

/** 仅供单元测试重置内存缓存与持久化存储。 */
export function resetSingleKeyShortcutsForTest(): void {
  singleKeyShortcutsState = null;
  try {
    if (typeof window !== "undefined") {
      window.localStorage.removeItem(SINGLE_KEY_SHORTCUTS_STORAGE_KEY);
    }
  } catch {
    // 忽略测试环境存储受限
  }
  for (const listener of listeners) listener();
}

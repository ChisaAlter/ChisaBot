import { QueryClientContext } from "@tanstack/react-query";
import { useContext, useEffect, useSyncExternalStore } from "react";
import { tryClient } from "@/lib/client";
import {
  type BusySendMode,
  DEFAULT_BUSY_SEND_MODE,
  isBusySendMode,
  normalizeBusySendMode,
} from "../../../../shared/user-preferences";
import {
  readStoredPreference,
  writeStoredPreference,
} from "../preference-storage";

export {
  type BusySendMode,
  DEFAULT_BUSY_SEND_MODE,
  isBusySendMode,
  normalizeBusySendMode,
};

export const BUSY_SEND_MODE_STORAGE_KEY = "chisabot.busy-send-mode";

let busySendModeState: BusySendMode | null = null;
let localWriteSeq = 0;
let storageListenerInstalled = false;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

function readBusySendMode(): BusySendMode {
  if (busySendModeState === null) {
    busySendModeState = normalizeBusySendMode(
      readStoredPreference(BUSY_SEND_MODE_STORAGE_KEY),
    );
  }
  return busySendModeState;
}

export function getBusySendMode(): BusySendMode {
  return readBusySendMode();
}

export function subscribeBusySendMode(listener: () => void): () => void {
  installBusySendMode();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** 跨标签页同步：仅在外部标签页变更 storage 时触发，避免循环写回。 */
export function syncBusySendModeFromStorage(key: string | null): void {
  if (key !== null && key !== BUSY_SEND_MODE_STORAGE_KEY) return;
  const next = normalizeBusySendMode(
    readStoredPreference(BUSY_SEND_MODE_STORAGE_KEY),
  );
  if (busySendModeState === next) return;
  busySendModeState = next;
  emit();
}

export function installBusySendMode(): void {
  readBusySendMode();
  if (typeof window !== "undefined" && !storageListenerInstalled) {
    storageListenerInstalled = true;
    window.addEventListener("storage", (event) => {
      if (event.storageArea && event.storageArea !== window.localStorage) {
        return;
      }
      syncBusySendModeFromStorage(event.key);
    });
  }
}

/** 从服务端 `/api/settings/preferences` 响应回填本地缓存（不触发写回）。 */
export function hydrateBusySendModeFromServer(
  prefs: { busySendMode?: unknown } | null | undefined,
): void {
  if (!prefs || !isBusySendMode(prefs.busySendMode)) return;
  const next = prefs.busySendMode;
  writeStoredPreference(BUSY_SEND_MODE_STORAGE_KEY, next);
  if (busySendModeState === next) return;
  busySendModeState = next;
  emit();
}

function isPreferencesQueryKey(queryKey: readonly unknown[]): boolean {
  return (
    queryKey.length >= 2 &&
    queryKey[0] === "settings" &&
    queryKey[1] === "preferences"
  );
}

/**
 * 切换 AI 忙碌时发送消息的模式：
 * - 立即更新内存缓存与 `localStorage` 并通知当前标签页订阅者；
 * - 默认向 `/api/settings/preferences` 发起 best-effort `PATCH` 同步多端。
 */
export function setBusySendMode(
  mode: BusySendMode,
  options?: { syncServer?: boolean },
): void {
  const next = normalizeBusySendMode(mode);
  const changed = readBusySendMode() !== next;
  busySendModeState = next;
  writeStoredPreference(BUSY_SEND_MODE_STORAGE_KEY, next);
  const writeToken = ++localWriteSeq;
  if (changed) emit();

  if (options?.syncServer === false) return;

  void tryClient("/api/settings/preferences", {
    method: "PATCH",
    body: { busySendMode: next },
  })
    .then(async (response) => {
      if (!response.ok || writeToken !== localWriteSeq) return;
      const body = (await response.json().catch(() => null)) as {
        preferences?: { busySendMode?: unknown };
      } | null;
      if (writeToken !== localWriteSeq) return;
      hydrateBusySendModeFromServer(body?.preferences);
    })
    .catch(() => {
      // 离线或未登录时保留本机偏好，不阻塞切换。
    });
}

/**
 * 读取当前 AI 忙碌发送模式；若外层挂载了 TanStack Query 的用户偏好缓存，被动监听并同步服务端值，
 * 不主动发起额外请求，也不会在无 QueryClientProvider 的独立测试里报错。
 */
export function useBusySendMode(): BusySendMode {
  const mode = useSyncExternalStore(
    subscribeBusySendMode,
    getBusySendMode,
    () => DEFAULT_BUSY_SEND_MODE,
  );
  const queryClient = useContext(QueryClientContext);

  useEffect(() => {
    if (!queryClient) return;
    const cache = queryClient.getQueryCache();
    const adoptFromCache = () => {
      for (const query of cache.getAll()) {
        if (!isPreferencesQueryKey(query.queryKey)) continue;
        const data = query.state.data as { busySendMode?: unknown } | undefined;
        if (data && isBusySendMode(data.busySendMode)) {
          hydrateBusySendModeFromServer(data);
          break;
        }
      }
    };
    adoptFromCache();
    return cache.subscribe((event) => {
      if (
        event.type !== "updated" ||
        !isPreferencesQueryKey(event.query.queryKey)
      ) {
        return;
      }
      const data = event.query.state.data as
        | { busySendMode?: unknown }
        | undefined;
      if (data && isBusySendMode(data.busySendMode)) {
        hydrateBusySendModeFromServer(data);
      }
    });
  }, [queryClient]);

  return mode;
}

/** 仅供单元测试重置内存缓存、写入序号与持久化存储。 */
export function resetBusySendModeForTest(): void {
  busySendModeState = null;
  localWriteSeq = 0;
  try {
    if (typeof window !== "undefined") {
      window.localStorage.removeItem(BUSY_SEND_MODE_STORAGE_KEY);
    }
  } catch {
    // 忽略测试环境存储受限
  }
  emit();
}

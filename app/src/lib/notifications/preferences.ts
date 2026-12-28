import { useSyncExternalStore } from "react";
import { getPrivacyMask, usePrivacyMask } from "@/lib/privacy-mask";

export const DESKTOP_NOTIFICATIONS_STORAGE_KEY =
  "chisabot.desktop-notifications";
export const NOTIFICATION_EXCERPT_STORAGE_KEY = "chisabot.notification-excerpt";

type LocalBoolStore = {
  get: () => boolean;
  set: (enabled: boolean) => void;
  subscribe: (listener: () => void) => () => void;
};

function parseStoredBoolean(
  raw: string | null,
  defaultValue: boolean,
): boolean {
  if (raw === null) return defaultValue;
  if (raw === "1" || raw === "on" || raw === "true") return true;
  if (raw === "0" || raw === "off" || raw === "false") return false;
  return defaultValue;
}

function createLocalBooleanPreference(
  storageKey: string,
  defaultValue: boolean,
): LocalBoolStore {
  let memoryFallback = defaultValue;
  const listeners = new Set<() => void>();

  const handleStorage = (event: StorageEvent) => {
    if (
      typeof window !== "undefined" &&
      event.storageArea &&
      event.storageArea !== window.localStorage
    ) {
      return;
    }
    if (event.key !== null && event.key !== storageKey) return;
    for (const listener of listeners) listener();
  };

  const get = (): boolean => {
    if (typeof window === "undefined") return memoryFallback;
    try {
      const raw = window.localStorage.getItem(storageKey);
      return parseStoredBoolean(raw, defaultValue);
    } catch {
      return memoryFallback;
    }
  };

  const set = (enabled: boolean): void => {
    const previous = get();
    memoryFallback = enabled;
    if (typeof window !== "undefined") {
      try {
        window.localStorage.setItem(storageKey, enabled ? "1" : "0");
      } catch {
        // 私密窗口或配额满时保留内存态生效
      }
    }
    if (previous !== enabled) {
      for (const listener of listeners) listener();
    }
  };

  const subscribe = (listener: () => void): (() => void) => {
    if (listeners.size === 0 && typeof window !== "undefined") {
      window.addEventListener("storage", handleStorage);
    }
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0 && typeof window !== "undefined") {
        window.removeEventListener("storage", handleStorage);
      }
    };
  };

  return { get, set, subscribe };
}

const desktopNotificationsStore = createLocalBooleanPreference(
  DESKTOP_NOTIFICATIONS_STORAGE_KEY,
  true,
);
const notificationExcerptStore = createLocalBooleanPreference(
  NOTIFICATION_EXCERPT_STORAGE_KEY,
  true,
);

export function getDesktopNotificationsEnabled(): boolean {
  return desktopNotificationsStore.get();
}

export function setDesktopNotificationsEnabled(enabled: boolean): void {
  desktopNotificationsStore.set(enabled);
}

export function useDesktopNotificationsEnabled(): boolean {
  return useSyncExternalStore(
    desktopNotificationsStore.subscribe,
    desktopNotificationsStore.get,
    () => true,
  );
}

export function getNotificationExcerptEnabled(): boolean {
  return notificationExcerptStore.get();
}

export function setNotificationExcerptEnabled(enabled: boolean): void {
  notificationExcerptStore.set(enabled);
}

export function useNotificationExcerptEnabled(): boolean {
  return useSyncExternalStore(
    notificationExcerptStore.subscribe,
    notificationExcerptStore.get,
    () => true,
  );
}

/** 仅当本地开启「在通知中显示消息摘要」且全局隐私遮罩未开启时，才允许在系统通知暴露消息摘要。 */
export function isNotificationExcerptAllowed(): boolean {
  return getNotificationExcerptEnabled() && !getPrivacyMask();
}

export function useNotificationExcerptAllowed(): boolean {
  const excerptEnabled = useNotificationExcerptEnabled();
  const privacyMaskActive = usePrivacyMask();
  return excerptEnabled && !privacyMaskActive;
}

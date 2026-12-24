import { useSyncExternalStore } from "react";
import { hasMessage, type MessageKey, t } from "@/lib/i18n";

export const APP_TITLE = "ChisaBot";

/**
 * Formats a page title as `<Page Name> · ChisaBot` (WCAG 2.2 SC 2.4.2 / Technique G88).
 * Falls back to `ChisaBot` when no page name is provided.
 */
export function formatPageTitle(pageName?: string): string {
  const trimmed = pageName?.trim();
  return trimmed ? `${trimmed} · ${APP_TITLE}` : APP_TITLE;
}

export const PAGE_TITLE_KEY_META = "chisabot-title-key";

/**
 * Helper for TanStack Router `head()` route metadata definitions.
 * A message key is translated; any other string is used as-is.
 */
export function pageHead(pageName?: string) {
  if (pageName && hasMessage(pageName)) return pageHeadKey(pageName);
  return {
    meta: [{ title: formatPageTitle(pageName) }],
  };
}

/**
 * Route title backed by an i18n key. `RouteAnnouncer` reads the key meta back so switching the
 * interface language updates `document.title` without remounting the route.
 */
export function pageHeadKey(key: MessageKey) {
  return {
    meta: [
      { title: formatPageTitle(t(key)) },
      { name: PAGE_TITLE_KEY_META, content: key },
    ],
  };
}

export type DynamicPageTitleEntry = {
  pathname: string;
  title: string;
};

let dynamicTitleEntry: DynamicPageTitleEntry | null = null;
const dynamicTitleListeners = new Set<() => void>();

function notifyDynamicTitleListeners(): void {
  for (const listener of dynamicTitleListeners) listener();
}

function subscribeDynamicTitle(listener: () => void): () => void {
  dynamicTitleListeners.add(listener);
  return () => dynamicTitleListeners.delete(listener);
}

export function getDynamicPageTitle(): DynamicPageTitleEntry | null {
  return dynamicTitleEntry;
}

/** 由叶子页面（如频道页）登记实时标题，交由顶层 RouteAnnouncer 单点写入 document.title 并播报。 */
export function setDynamicPageTitle(entry: DynamicPageTitleEntry): void {
  if (
    dynamicTitleEntry?.pathname === entry.pathname &&
    dynamicTitleEntry.title === entry.title
  ) {
    return;
  }
  dynamicTitleEntry = entry;
  notifyDynamicTitleListeners();
}

export function clearDynamicPageTitle(pathname: string): void {
  if (dynamicTitleEntry?.pathname !== pathname) return;
  dynamicTitleEntry = null;
  notifyDynamicTitleListeners();
}

export function useDynamicPageTitle(pathname: string): string | null {
  const entry = useSyncExternalStore(
    subscribeDynamicTitle,
    getDynamicPageTitle,
    () => null,
  );
  return entry && entry.pathname === pathname ? entry.title : null;
}

export function resetDynamicPageTitleForTest(): void {
  dynamicTitleEntry = null;
  notifyDynamicTitleListeners();
}

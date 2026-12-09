import { useSyncExternalStore } from "react";

export const APP_TITLE = "ChisaBot";

/**
 * Formats a page title as `<Page Name> · ChisaBot` (WCAG 2.2 SC 2.4.2 / Technique G88).
 * Falls back to `ChisaBot` when no page name is provided.
 */
export function formatPageTitle(pageName?: string): string {
  const trimmed = pageName?.trim();
  return trimmed ? `${trimmed} · ${APP_TITLE}` : APP_TITLE;
}

/**
 * Helper for TanStack Router `head()` route metadata definitions.
 */
export function pageHead(pageName?: string) {
  return {
    meta: [{ title: formatPageTitle(pageName) }],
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

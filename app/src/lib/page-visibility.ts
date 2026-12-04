import { useSyncExternalStore } from "react";

/** 当前页面标签页是否在前台可见（SSR 视作可见）。 */
export function isPageVisible(): boolean {
  if (typeof document === "undefined") return true;
  return document.visibilityState !== "hidden" && !document.hidden;
}

/** 订阅浏览器 `visibilitychange` 事件，供 `useSyncExternalStore` 与轮询开关复用。 */
export function subscribePageVisibility(onStoreChange: () => void): () => void {
  if (typeof document === "undefined") return () => {};
  document.addEventListener("visibilitychange", onStoreChange);
  return () => document.removeEventListener("visibilitychange", onStoreChange);
}

function getServerPageVisible(): boolean {
  return true;
}

/** 订阅标签页前台可见性（仅看 `document` 可见性，不含 KeepAlive 状态）。 */
export function useDocumentVisible(): boolean {
  return useSyncExternalStore(
    subscribePageVisibility,
    isPageVisible,
    getServerPageVisible,
  );
}

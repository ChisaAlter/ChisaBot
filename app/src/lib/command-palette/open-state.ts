import { useSyncExternalStore } from "react";

/**
 * 设置命令面板的全局开关：GlassShell 的 Ctrl/⌘+K 与面板自身共用，
 * 面板挂在 `_authed`，所以设置 / 管理 / 桌面设置窗口都能唤出。
 */
let open = false;
const listeners = new Set<() => void>();

function emit() {
  for (const listener of listeners) listener();
}

export function openCommandPalette(): void {
  if (open) return;
  open = true;
  emit();
}

export function closeCommandPalette(): void {
  if (!open) return;
  open = false;
  emit();
}

export function toggleCommandPalette(): void {
  open = !open;
  emit();
}

export function isCommandPaletteOpen(): boolean {
  return open;
}

export function useCommandPaletteOpen(): boolean {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => open,
    () => false,
  );
}

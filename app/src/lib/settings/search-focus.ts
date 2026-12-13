let settingsSearchFocusPending = false;
const settingsSearchFocusListeners = new Set<() => void>();

/** 由 GlassShell 的 Ctrl/⌘+K 统一入口请求聚焦设置搜索框（无 UI / registry 依赖）。 */
export function requestSettingsSearchFocus() {
  settingsSearchFocusPending = true;
  for (const listener of settingsSearchFocusListeners) listener();
}

export function takeSettingsSearchFocus(): boolean {
  const pending = settingsSearchFocusPending;
  settingsSearchFocusPending = false;
  return pending;
}

export function onSettingsSearchFocusRequest(listener: () => void) {
  settingsSearchFocusListeners.add(listener);
  return () => {
    settingsSearchFocusListeners.delete(listener);
  };
}

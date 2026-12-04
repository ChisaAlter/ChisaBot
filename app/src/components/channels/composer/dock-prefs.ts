import {
  type DockEntry,
  type DockMode,
  type DockPrefsV2,
  parseDockPrefs,
} from "./dock-geometry";

export const COMPOSER_DOCK_STORAGE_KEY = "chisabot.composer-dock";

let cachedPrefs: DockPrefsV2 | null = null;
let lastStorageRaw: string | null | undefined;

function safeReadStorageRaw(): string | null {
  try {
    return typeof window !== "undefined"
      ? window.localStorage.getItem(COMPOSER_DOCK_STORAGE_KEY)
      : null;
  } catch {
    return null;
  }
}

export function readDockPrefs(): DockPrefsV2 {
  const raw = safeReadStorageRaw();
  if (cachedPrefs !== null && raw === lastStorageRaw) {
    return cachedPrefs;
  }
  const parsed = parseDockPrefs(raw);
  cachedPrefs = parsed;
  lastStorageRaw = raw;
  return parsed;
}

function commitDockPrefs(nextPrefs: DockPrefsV2): DockPrefsV2 {
  cachedPrefs = nextPrefs;
  try {
    if (typeof window !== "undefined") {
      if (nextPrefs.wide || nextPrefs.narrow) {
        const serialized = JSON.stringify(nextPrefs);
        window.localStorage.setItem(COMPOSER_DOCK_STORAGE_KEY, serialized);
        lastStorageRaw = serialized;
      } else {
        window.localStorage.removeItem(COMPOSER_DOCK_STORAGE_KEY);
        lastStorageRaw = null;
      }
    }
  } catch {
    // 存储不可用时保留模块级内存缓存，保证所有挂载标签页一致且写入恢复时不丢态。
  }
  return nextPrefs;
}

export function saveDockModePref(mode: DockMode, entry: DockEntry): DockPrefsV2 {
  const latest = readDockPrefs();
  return commitDockPrefs({
    ...latest,
    v: 2,
    [mode]: entry,
  });
}

export function resetDockModePref(mode: DockMode | null): DockPrefsV2 {
  const latest = readDockPrefs();
  if (!mode) return commitDockPrefs({ v: 2 });
  const otherMode = mode === "wide" ? "narrow" : "wide";
  const preserved = latest[otherMode];
  return commitDockPrefs(preserved ? { v: 2, [otherMode]: preserved } : { v: 2 });
}

export function resetDockPrefsCache(): void {
  cachedPrefs = null;
  lastStorageRaw = undefined;
}

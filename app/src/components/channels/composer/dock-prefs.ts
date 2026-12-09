import {
  type DockEntry,
  type DockMode,
  type DockPrefsV3,
  parseDockPrefs,
} from "./dock-geometry";

export const COMPOSER_DOCK_STORAGE_KEY = "chisabot.composer-dock";

let cachedPrefs: DockPrefsV3 | null = null;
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

export function readDockPrefs(): DockPrefsV3 {
  const raw = safeReadStorageRaw();
  if (cachedPrefs !== null && raw === lastStorageRaw) {
    return cachedPrefs;
  }
  const parsed = parseDockPrefs(raw);
  if (raw !== null && !parsed.wide && !parsed.narrow) {
    // 丢弃旧版（v1/v2）或损坏缓存，并清理存储键以避免反复读取错位历史值。
    try {
      if (typeof window !== "undefined") {
        window.localStorage.removeItem(COMPOSER_DOCK_STORAGE_KEY);
      }
    } catch {
      // 存储不可用时跳过清理，保留内存解析结果。
    }
    cachedPrefs = parsed;
    lastStorageRaw = null;
    return parsed;
  }
  cachedPrefs = parsed;
  lastStorageRaw = raw;
  return parsed;
}

function commitDockPrefs(nextPrefs: DockPrefsV3): DockPrefsV3 {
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

export function saveDockModePref(
  mode: DockMode,
  entry: DockEntry,
): DockPrefsV3 {
  const latest = readDockPrefs();
  return commitDockPrefs({
    ...latest,
    v: 3,
    [mode]: entry,
  });
}

export function resetDockModePref(mode: DockMode | null): DockPrefsV3 {
  const latest = readDockPrefs();
  if (!mode) return commitDockPrefs({ v: 3 });
  const otherMode = mode === "wide" ? "narrow" : "wide";
  const preserved = latest[otherMode];
  return commitDockPrefs(
    preserved ? { v: 3, [otherMode]: preserved } : { v: 3 },
  );
}

export function resetDockPrefsCache(): void {
  cachedPrefs = null;
  lastStorageRaw = undefined;
}

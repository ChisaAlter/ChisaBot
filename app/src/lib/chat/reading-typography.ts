import { type CSSProperties, useSyncExternalStore } from "react";
import {
  readStoredPreference,
  writeStoredPreference,
} from "@/lib/preference-storage";

/**
 * 对话阅读排版偏好（阅读字号四档 + 代码块自动折行）：
 * - 严格通过 `--chat-reading-size` 与 `data-chat-reading-size` / `data-chat-code-wrap` 驱动 `.chat-prose`；
 * - 绝不修改根 `<html>` 的 `font-size` / `rem`，确保侧栏、顶栏、导航按钮与设置控件几何尺寸恒定不变。
 */
export type ReadingSizeId = "compact" | "standard" | "relaxed" | "large";

export type ReadingSizePreset = {
  readonly id: ReadingSizeId;
  readonly label: string;
  readonly px: number;
  readonly codePx: number;
  readonly description: string;
};

export const CHAT_CODE_SIZE_RATIO = 0.875;
export const CHAT_READING_LINE_HEIGHT = 1.65;

export const READING_SIZE_PRESETS: readonly ReadingSizePreset[] = [
  {
    id: "compact",
    label: "紧凑",
    px: 14,
    codePx: 14 * CHAT_CODE_SIZE_RATIO,
    description: "14px · 单屏容纳更多对话密度",
  },
  {
    id: "standard",
    label: "标准",
    px: 15,
    codePx: 15 * CHAT_CODE_SIZE_RATIO,
    description: "15px · 默认均衡中文阅读比例",
  },
  {
    id: "relaxed",
    label: "舒朗",
    px: 17,
    codePx: 17 * CHAT_CODE_SIZE_RATIO,
    description: "17px · 长文深度阅读更轻松",
  },
  {
    id: "large",
    label: "大字",
    px: 18,
    codePx: 18 * CHAT_CODE_SIZE_RATIO,
    description: "18px · 高辨识度宽裕排印",
  },
] as const;

const READING_SIZE_PX_MAP: Readonly<Record<ReadingSizeId, number>> = {
  compact: 14,
  standard: 15,
  relaxed: 17,
  large: 18,
};

export const DEFAULT_READING_SIZE: ReadingSizeId = "standard";
export const DEFAULT_CHAT_CODE_WRAP = false;

export const READING_SIZE_STORAGE_KEY = "chisabot.chat-reading-size";
export const CHAT_CODE_WRAP_STORAGE_KEY = "chisabot.chat-code-wrap";

export type ReadingTypographyState = {
  readonly size: ReadingSizeId;
  readonly sizePx: number;
  readonly codeWrap: boolean;
};

const SERVER_SNAPSHOT: ReadingTypographyState = {
  size: DEFAULT_READING_SIZE,
  sizePx: READING_SIZE_PX_MAP[DEFAULT_READING_SIZE],
  codeWrap: DEFAULT_CHAT_CODE_WRAP,
};

let cachedState: ReadingTypographyState | null = null;
let storageListenerInstalled = false;
const listeners = new Set<() => void>();

export function isReadingSizeId(value: unknown): value is ReadingSizeId {
  return (
    value === "compact" ||
    value === "standard" ||
    value === "relaxed" ||
    value === "large"
  );
}

export function readingSizeToPx(size: ReadingSizeId): number {
  return READING_SIZE_PX_MAP[size];
}

function parseStoredReadingSize(raw: string | null): ReadingSizeId {
  if (isReadingSizeId(raw)) return raw;
  return DEFAULT_READING_SIZE;
}

function parseStoredCodeWrap(raw: string | null): boolean {
  return raw === "1" || raw === "on" || raw === "true";
}

function buildSnapshot(
  size: ReadingSizeId,
  codeWrap: boolean,
): ReadingTypographyState {
  return {
    size,
    sizePx: READING_SIZE_PX_MAP[size],
    codeWrap,
  };
}

/** 将阅读字号与代码折行状态同步至根 `document.documentElement`（不动根 `font-size` / `rem`）。 */
export function applyReadingTypographyToDocument(
  state: ReadingTypographyState,
  doc: Document | undefined = typeof document !== "undefined"
    ? document
    : undefined,
): void {
  const root = doc?.documentElement;
  if (!root) return;
  root.dataset.chatReadingSize = state.size;
  root.style.setProperty("--chat-reading-size", `${state.sizePx}px`);
  root.dataset.chatCodeWrap = state.codeWrap ? "on" : "off";
}

function ensureState(): ReadingTypographyState {
  if (cachedState === null) {
    const size = parseStoredReadingSize(
      readStoredPreference(READING_SIZE_STORAGE_KEY),
    );
    const codeWrap = parseStoredCodeWrap(
      readStoredPreference(CHAT_CODE_WRAP_STORAGE_KEY),
    );
    cachedState = buildSnapshot(size, codeWrap);
    applyReadingTypographyToDocument(cachedState);
  }
  return cachedState;
}

export function getReadingTypography(): ReadingTypographyState {
  return ensureState();
}

export function subscribeReadingTypography(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useReadingTypography(): ReadingTypographyState {
  installReadingTypography();
  return useSyncExternalStore(
    subscribeReadingTypography,
    getReadingTypography,
    () => SERVER_SNAPSHOT,
  );
}

export function setReadingSize(size: ReadingSizeId): void {
  if (!isReadingSizeId(size)) return;
  const current = ensureState();
  if (current.size === size) {
    applyReadingTypographyToDocument(current);
    return;
  }
  cachedState = buildSnapshot(size, current.codeWrap);
  writeStoredPreference(READING_SIZE_STORAGE_KEY, size);
  applyReadingTypographyToDocument(cachedState);
  for (const listener of listeners) listener();
}

export function setChatCodeWrap(codeWrap: boolean): void {
  const nextWrap = Boolean(codeWrap);
  const current = ensureState();
  if (current.codeWrap === nextWrap) {
    applyReadingTypographyToDocument(current);
    return;
  }
  cachedState = buildSnapshot(current.size, nextWrap);
  writeStoredPreference(CHAT_CODE_WRAP_STORAGE_KEY, nextWrap ? "on" : "off");
  applyReadingTypographyToDocument(cachedState);
  for (const listener of listeners) listener();
}

export function isDefaultReadingTypography(
  state: ReadingTypographyState = ensureState(),
): boolean {
  return (
    state.size === DEFAULT_READING_SIZE &&
    state.codeWrap === DEFAULT_CHAT_CODE_WRAP
  );
}

export function resetReadingTypography(): void {
  const current = ensureState();
  const next = buildSnapshot(DEFAULT_READING_SIZE, DEFAULT_CHAT_CODE_WRAP);
  cachedState = next;
  writeStoredPreference(READING_SIZE_STORAGE_KEY, DEFAULT_READING_SIZE);
  writeStoredPreference(
    CHAT_CODE_WRAP_STORAGE_KEY,
    DEFAULT_CHAT_CODE_WRAP ? "on" : "off",
  );
  applyReadingTypographyToDocument(next);
  if (current.size !== next.size || current.codeWrap !== next.codeWrap) {
    for (const listener of listeners) listener();
  }
}

/** 生成局部作用域实时预览容器的 CSS 变量样式，不影响外层设置界面排版。 */
export function getReadingPreviewStyle(
  size: ReadingSizeId = ensureState().size,
): CSSProperties {
  return {
    "--chat-reading-size": `${READING_SIZE_PX_MAP[size]}px`,
  } as CSSProperties;
}

/** 跨标签页同步：响应外部标签页 storage 变更并刷新 `document.documentElement`。 */
export function syncReadingTypographyFromStorage(key: string | null): void {
  if (
    key !== null &&
    key !== READING_SIZE_STORAGE_KEY &&
    key !== CHAT_CODE_WRAP_STORAGE_KEY
  ) {
    return;
  }
  const nextSize = parseStoredReadingSize(
    readStoredPreference(READING_SIZE_STORAGE_KEY),
  );
  const nextWrap = parseStoredCodeWrap(
    readStoredPreference(CHAT_CODE_WRAP_STORAGE_KEY),
  );
  if (
    cachedState !== null &&
    cachedState.size === nextSize &&
    cachedState.codeWrap === nextWrap
  ) {
    applyReadingTypographyToDocument(cachedState);
    return;
  }
  cachedState = buildSnapshot(nextSize, nextWrap);
  applyReadingTypographyToDocument(cachedState);
  for (const listener of listeners) listener();
}

export function installReadingTypography(): void {
  const state = ensureState();
  applyReadingTypographyToDocument(state);
  if (typeof window !== "undefined" && !storageListenerInstalled) {
    storageListenerInstalled = true;
    window.addEventListener("storage", (event) => {
      if (event.storageArea && event.storageArea !== window.localStorage) {
        return;
      }
      syncReadingTypographyFromStorage(event.key);
    });
  }
}

/** 仅供单元测试重置内存快照、localStorage 与根元素排版属性。 */
export function resetReadingTypographyForTest(): void {
  cachedState = null;
  try {
    if (typeof window !== "undefined") {
      window.localStorage.removeItem(READING_SIZE_STORAGE_KEY);
      window.localStorage.removeItem(CHAT_CODE_WRAP_STORAGE_KEY);
    }
  } catch {
    // 忽略受限存储环境
  }
  const fresh = ensureState();
  applyReadingTypographyToDocument(fresh);
  for (const listener of listeners) listener();
}

if (typeof window !== "undefined" && typeof document !== "undefined") {
  installReadingTypography();
}

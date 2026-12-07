/**
 * 悬浮输入框（ComposerDock）的矩形拖拽几何：边 / 角跟随指针，对侧固定，最小尺寸与面板边界夹住。
 * 纯函数，app/tests/composer-dock.test.ts 直接测。
 */

export type DockRect = {
  /** 左边缘距面板左边（px）。 */
  x: number;
  /** 下边缘距面板底边（px）。 */
  b: number;
  /** 外框宽（px）。 */
  w: number;
  /** 外框高（px）；null = 内容自然高（还没竖向拖过，或收起的横条）。 */
  h: number | null;
};

export type DockDir = "n" | "e" | "s" | "w" | "ne" | "nw" | "se" | "sw";

export type DockMode = "wide" | "narrow";

export const DOCK_WIDE_MIN_PANE_W = 860;
const LEGACY_V1_NARROW_DISCARD_THRESHOLD_W = 560;
const DOCK_CENTER_SNAP_PX = 6;

export type DockEntry = {
  /** 相对面板水平中心的偏移（px）。 */
  dx: number;
  b: number;
  w: number;
  h: number | null;
};

export type DockPrefsV2 = {
  v: 2;
  wide?: DockEntry;
  narrow?: DockEntry;
};

export const DOCK_MIN_W = 320;
export const DOCK_MIN_H = 120;

const clamp = (v: number, lo: number, hi: number) =>
  Math.min(hi, Math.max(lo, v));

/**
 * @param contentH 框当前内容高（h 为 null 的自然高框用它定「搬」的边界）。
 */
export function applyDockDrag(
  rect: DockRect,
  dir: DockDir,
  dx: number,
  dy: number,
  pane: { w: number; h: number },
  contentH: number,
): DockRect {
  const minW = Math.min(DOCK_MIN_W, Math.max(0, pane.w));
  const minH = Math.min(DOCK_MIN_H, Math.max(0, pane.h));
  let { x, b, w, h } = rect;
  if (dir.includes("w")) {
    const nx = clamp(x + dx, 0, Math.max(0, x + w - minW));
    w += x - nx;
    x = nx;
  }
  if (dir.includes("e")) {
    w = clamp(w + dx, minW, Math.max(minW, pane.w - x));
  }
  if (h !== null && dir.includes("n")) {
    // 顶边跟随指针，底边不动：只动 h。
    h = clamp(h - dy, minH, Math.max(minH, pane.h - b));
  }
  if (dir.includes("s")) {
    if (h === null) {
      // 自然高的框下边条是「搬」：底边跟着指针，内容高不变（横条上下挪位置）。
      b = clamp(b - dy, 0, Math.max(0, pane.h - contentH));
    } else {
      // 定高框下边条是「缩」：顶边不动，h + b 不变。
      const top = h + b;
      h = clamp(h + dy, minH, Math.max(minH, top));
      b = top - h;
    }
  }
  return { x, b, w, h };
}

export function clampDockRect(
  rect: DockRect,
  pane: { w: number; h: number },
  contentH = DOCK_MIN_H,
): DockRect {
  const minW = Math.min(DOCK_MIN_W, Math.max(0, pane.w));
  const minH = Math.min(DOCK_MIN_H, Math.max(0, pane.h));
  const w = clamp(rect.w, minW, Math.max(minW, pane.w));
  const x = clamp(rect.x, 0, Math.max(0, pane.w - w));
  if (rect.h === null) {
    const occupiedH = Math.max(minH, Number.isFinite(contentH) ? contentH : minH);
    const b = clamp(rect.b, 0, Math.max(0, pane.h - occupiedH));
    return { x, b, w, h: null };
  }
  const b = clamp(rect.b, 0, Math.max(0, pane.h - minH));
  const h = clamp(rect.h, minH, Math.max(minH, pane.h - b));
  return { x, b, w, h };
}

export function dockModeForPane(paneW: number): DockMode {
  return paneW >= DOCK_WIDE_MIN_PANE_W ? "wide" : "narrow";
}

export function dockRectToEntry(rect: DockRect, paneW: number): DockEntry {
  const rawDx = rect.x + rect.w / 2 - paneW / 2;
  const dx = Math.abs(rawDx) <= DOCK_CENTER_SNAP_PX ? 0 : Math.round(rawDx);
  return {
    dx,
    b: Math.round(rect.b),
    w: Math.round(rect.w),
    h: rect.h === null ? null : Math.round(rect.h),
  };
}

export function dockEntryToRect(
  entry: DockEntry,
  pane: { w: number; h: number },
  contentH = DOCK_MIN_H,
): DockRect {
  const x = Math.round(pane.w / 2 + entry.dx - entry.w / 2);
  return clampDockRect(
    { x, b: entry.b, w: entry.w, h: entry.h },
    pane,
    contentH,
  );
}

function normalizeDockEntry(value: unknown): DockEntry | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const v = value as Partial<DockEntry>;
  if (
    typeof v.dx !== "number" ||
    !Number.isFinite(v.dx) ||
    typeof v.b !== "number" ||
    !Number.isFinite(v.b) ||
    typeof v.w !== "number" ||
    !Number.isFinite(v.w) ||
    v.w <= 0
  ) {
    return undefined;
  }
  const h =
    v.h === null || v.h === undefined
      ? null
      : typeof v.h === "number" && Number.isFinite(v.h)
        ? Math.round(v.h)
        : undefined;
  if (h === undefined) return undefined;
  return {
    dx: Math.round(v.dx),
    b: Math.round(v.b),
    w: Math.round(v.w),
    h,
  };
}

export function parseDockPrefs(raw: string | null): DockPrefsV2 {
  if (!raw) return { v: 2 };
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { v: 2 };
    }
    if (parsed.v === 2) {
      const wide = normalizeDockEntry(parsed.wide);
      const narrow = normalizeDockEntry(parsed.narrow);
      return {
        v: 2,
        ...(wide ? { wide } : {}),
        ...(narrow ? { narrow } : {}),
      };
    }
    if (
      typeof parsed.x === "number" &&
      Number.isFinite(parsed.x) &&
      typeof parsed.b === "number" &&
      Number.isFinite(parsed.b) &&
      typeof parsed.w === "number" &&
      Number.isFinite(parsed.w)
    ) {
      if (parsed.w < LEGACY_V1_NARROW_DISCARD_THRESHOLD_W) {
        return { v: 2 };
      }
      const h =
        typeof parsed.h === "number" && Number.isFinite(parsed.h)
          ? Math.round(parsed.h)
          : null;
      return {
        v: 2,
        wide: {
          dx: 0,
          b: Math.round(parsed.b),
          w: Math.round(parsed.w),
          h,
        },
      };
    }
    return { v: 2 };
  } catch {
    return { v: 2 };
  }
}

export type ComposerShape = "pill" | "card";

export type RectLike = {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
};

export type HandlesOverlayBounds = {
  left: number;
  top: number;
  width: number;
  height: number;
};

/**
 * 依据真实可见框体（.composer-frame）相对面板（pane）的矩形计算起拖矩形，
 * 避免宽屏下 .chat-composer-box 占满 100% 宽度导致起拖瞬间跳成全屏宽。
 */
export function measureVisibleDockStartRect(
  targetRect: RectLike,
  paneRect: RectLike,
  pill: boolean,
  vertical: boolean,
  current: DockRect | null,
): { start: DockRect; contentH: number } {
  const effH = pill ? null : (current?.h ?? null);
  const start: DockRect = {
    x: current?.x ?? Math.round(targetRect.left - paneRect.left),
    b: current?.b ?? Math.max(0, Math.round(paneRect.bottom - targetRect.bottom)),
    w: current?.w ?? Math.round(targetRect.width),
    // 横条永远自然高；展开卡片第一次竖向拖时把当前可见框体高固化为起点。
    h: pill ? null : (effH ?? (vertical ? Math.round(targetRect.height) : null)),
  };
  return { start, contentH: Math.max(0, Math.round(targetRect.height)) };
}

/**
 * 将 .chat-dock-handles 精确贴合到 .composer-frame 真实可见框体边界（相对 .chat-composer-box），
 * 解决宽屏未停靠时把手悬空在透明左右留白处的问题。
 */
export function computeHandlesOverlayBounds(
  targetRect: RectLike,
  boxRect: RectLike,
): HandlesOverlayBounds | null {
  if (
    !Number.isFinite(targetRect.width) ||
    !Number.isFinite(targetRect.height) ||
    targetRect.width <= 0 ||
    targetRect.height <= 0
  ) {
    return null;
  }
  return {
    left: Math.round(targetRect.left - boxRect.left),
    top: Math.round(targetRect.top - boxRect.top),
    width: Math.round(targetRect.width),
    height: Math.round(targetRect.height),
  };
}

export function resolveDockRect(
  prefs: DockPrefsV2,
  pane: { w: number; h: number },
  contentH = DOCK_MIN_H,
): DockRect | null {
  const entry = prefs[dockModeForPane(pane.w)];
  if (!entry) return null;
  return dockEntryToRect(entry, pane, contentH);
}

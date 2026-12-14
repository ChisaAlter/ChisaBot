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
const DOCK_CENTER_SNAP_PX = 6;

export type DockEntry = {
  /** 相对面板水平中心的偏移（px）。 */
  dx: number;
  b: number;
  w: number;
  h: number | null;
};

export type DockPrefsV3 = {
  v: 3;
  wide?: DockEntry;
  narrow?: DockEntry;
};

export const DOCK_MIN_W = 320;
export const DOCK_MIN_H = 120;
/** 停靠态强制保留与默认未停靠一致的底部安全空隙（px），禁止触底裁切阴影。 */
export const DOCK_MIN_B = 16;
/** 贴底停靠护幕生效阈值（px）：仅在靠近底边时开启防透字护幕，拖高悬浮时不遮下文。 */
export const DOCK_BOTTOM_SCRIM_MAX_B = DOCK_MIN_B + 4;
/** 聊天区滚动容器挂载或替换时向所属 pane 冒泡请求 ComposerDock 立即同步底部留白与观察目标。 */
export const COMPOSER_INSET_REQUEST_EVENT = "chisabot:composer-inset-request";
/** ComposerDock 同步写完 padding-bottom 后通知 SettleAtEnd 同步贴底，绕开 ResizeObserver 深度推迟。 */
export const COMPOSER_INSET_SYNC_EVENT = "chisabot:composer-inset-sync";

const clamp = (v: number, lo: number, hi: number) =>
  Math.min(hi, Math.max(lo, v));

function minBottomFor(paneH: number, occupiedH: number): number {
  return Math.min(DOCK_MIN_B, Math.max(0, paneH - occupiedH));
}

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
    // 顶边跟随指针，底边不动：只动 h，且不把自然高小于 DOCK_MIN_H 的卡片反向撑大。
    const floorH = Math.min(minH, h);
    h = clamp(h - dy, floorH, Math.max(floorH, pane.h - b));
  }
  if (dir.includes("s")) {
    if (h === null) {
      // 自然高的框下边条是「搬」：底边跟着指针，内容高不变（横条上下挪位置），保留底部安全空隙。
      const minB = minBottomFor(pane.h, contentH);
      b = clamp(b - dy, minB, Math.max(minB, pane.h - contentH));
    } else {
      // 定高框下边条是「缩」：顶边不动，h + b 不变；兼容自然高低于 DOCK_MIN_H 的卡片首次向下拖不穿底边距。
      const top = h + b;
      const minB = minBottomFor(pane.h, Math.min(minH, h));
      const maxH = Math.max(0, top - minB);
      const floorH = Math.min(minH, maxH, h);
      h = clamp(h + dy, floorH, maxH);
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
    const minB = minBottomFor(pane.h, occupiedH);
    const b = clamp(rect.b, minB, Math.max(minB, pane.h - occupiedH));
    return { x, b, w, h: null };
  }
  const naturalH =
    Number.isFinite(contentH) && contentH > 0 ? Math.round(contentH) : minH;
  const floorH = Math.min(minH, naturalH);
  const minB = minBottomFor(pane.h, floorH);
  const b = clamp(rect.b, minB, Math.max(minB, pane.h - floorH));
  const h = clamp(rect.h, floorH, Math.max(floorH, pane.h - b));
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

export function parseDockPrefs(raw: string | null): DockPrefsV3 {
  if (!raw) return { v: 3 };
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { v: 3 };
    }
    // 升级至 v3：自动丢弃旧版（v1/v2）宽 704px/768px 或无底部安全下界的错位缓存。
    if (parsed.v === 3) {
      const wide = normalizeDockEntry(parsed.wide);
      const narrow = normalizeDockEntry(parsed.narrow);
      return {
        v: 3,
        ...(wide ? { wide } : {}),
        ...(narrow ? { narrow } : {}),
      };
    }
    return { v: 3 };
  } catch {
    return { v: 3 };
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
  const contentH = Math.max(0, Math.round(targetRect.height));
  const paneH =
    paneRect.height > 0
      ? paneRect.height
      : Math.max(0, paneRect.bottom - paneRect.top);
  const minB = minBottomFor(paneH, contentH);
  const effH = pill ? null : (current?.h ?? null);
  const measuredB = Math.max(
    minB,
    Math.round(paneRect.bottom - targetRect.bottom),
  );
  const start: DockRect = {
    x: current?.x ?? Math.round(targetRect.left - paneRect.left),
    b: current ? Math.max(minB, current.b) : measuredB,
    w: current?.w ?? Math.round(targetRect.width),
    // 横条永远自然高；展开卡片第一次竖向拖时把当前可见框体高固化为起点。
    h: pill ? null : (effH ?? (vertical ? contentH : null)),
  };
  return { start, contentH };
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
  prefs: DockPrefsV3,
  pane: { w: number; h: number },
  contentH = DOCK_MIN_H,
): DockRect | null {
  const entry = prefs[dockModeForPane(pane.w)];
  if (!entry) return null;
  return dockEntryToRect(entry, pane, contentH);
}

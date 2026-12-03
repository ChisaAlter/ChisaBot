"use strict";
/**
 * 桌面端主聊天窗口位置与尺寸记忆（v1）：
 * 支持多显示器（含负坐标）、DPI 缩放与外接屏拔出后的工作区裁剪，避免小窗模式（compact）污染正常主窗体记忆。
 */

const DEFAULT_CHAT_BOUNDS = Object.freeze({ width: 1280, height: 840 });
const MIN_CHAT_BOUNDS = Object.freeze({ minWidth: 380, minHeight: 560 });
// 高 DPI 屏幕（如 1080p@200% 工作区高度约 500 DIP）下允许低于 560 的有效尺寸持久化与恢复，仍拦截畸形极小值。
const ABSOLUTE_MIN_CHAT_BOUNDS = Object.freeze({ minWidth: 320, minHeight: 360 });
// 极端窄屏（如 300x350 工作区）允许与 effectiveMinBounds 对齐持久化，同时仍拦截 120x120 等畸形极小值。
const HARD_MIN_CHAT_BOUNDS = Object.freeze({ minWidth: 160, minHeight: 160 });

function captureMinBounds(area) {
  if (!area) return ABSOLUTE_MIN_CHAT_BOUNDS;
  return {
    minWidth: Math.min(
      ABSOLUTE_MIN_CHAT_BOUNDS.minWidth,
      Math.max(HARD_MIN_CHAT_BOUNDS.minWidth, area.width),
    ),
    minHeight: Math.min(
      ABSOLUTE_MIN_CHAT_BOUNDS.minHeight,
      Math.max(HARD_MIN_CHAT_BOUNDS.minHeight, area.height),
    ),
  };
}

function effectiveMinBounds(area) {
  if (!area) return { ...MIN_CHAT_BOUNDS };
  const absMinW = Math.min(ABSOLUTE_MIN_CHAT_BOUNDS.minWidth, area.width);
  const absMinH = Math.min(ABSOLUTE_MIN_CHAT_BOUNDS.minHeight, area.height);
  return {
    minWidth: Math.max(absMinW, Math.min(MIN_CHAT_BOUNDS.minWidth, area.width)),
    minHeight: Math.max(
      absMinH,
      Math.min(MIN_CHAT_BOUNDS.minHeight, area.height),
    ),
  };
}

function finiteInt(value) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n) : null;
}

function isSentinelOffscreen(x, y) {
  // Windows 最小化窗口会在部分版本短暂上报 (-32000, -32000)，绝不能写入配置覆盖正常位置；
  // 阈值收紧至 -30000，避免误伤超宽左副屏（如 -16800）的合法负坐标。
  return x <= -30000 || y <= -30000;
}

function sanitizeWindowBounds(raw, minBounds = ABSOLUTE_MIN_CHAT_BOUNDS) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  if (raw.v !== undefined && raw.v !== 1) return null;
  const rect = raw.normalBounds;
  if (!rect || typeof rect !== "object" || Array.isArray(rect)) return null;
  const x = finiteInt(rect.x);
  const y = finiteInt(rect.y);
  const width = finiteInt(rect.width);
  const height = finiteInt(rect.height);
  if (x === null || y === null || width === null || height === null) {
    return null;
  }
  if (isSentinelOffscreen(x, y)) return null;
  const minW = Math.max(
    1,
    finiteInt(minBounds?.minWidth) ?? ABSOLUTE_MIN_CHAT_BOUNDS.minWidth,
  );
  const minH = Math.max(
    1,
    finiteInt(minBounds?.minHeight) ?? ABSOLUTE_MIN_CHAT_BOUNDS.minHeight,
  );
  if (width < minW || height < minH) {
    return null;
  }
  const displayId = finiteInt(raw.displayId);
  return {
    v: 1,
    normalBounds: { x, y, width, height },
    maximized: Boolean(raw.maximized),
    ...(displayId !== null ? { displayId } : {}),
  };
}

function rectOverlapArea(a, b) {
  const left = Math.max(a.x, b.x);
  const top = Math.max(a.y, b.y);
  const right = Math.min(a.x + a.width, b.x + b.width);
  const bottom = Math.min(a.y + a.height, b.y + b.height);
  if (right <= left || bottom <= top) return 0;
  return (right - left) * (bottom - top);
}

function normalizeDisplay(display) {
  const area = display?.workArea || display?.bounds;
  if (!area) return null;
  const x = finiteInt(area.x);
  const y = finiteInt(area.y);
  const width = finiteInt(area.width);
  const height = finiteInt(area.height);
  if (
    x === null ||
    y === null ||
    !width ||
    !height ||
    width <= 0 ||
    height <= 0
  ) {
    return null;
  }
  return {
    id: finiteInt(display?.id),
    workArea: { x, y, width, height },
  };
}

function resolveInitialChatBounds(savedRaw, displaysInput = []) {
  const displays = (Array.isArray(displaysInput) ? displaysInput : [])
    .map(normalizeDisplay)
    .filter(Boolean);
  // 历史记录先按硬下限过滤，保留极小副屏拔出后的合法记录与最大化标记，后续再按目标显示器 workArea 裁剪。
  const saved = sanitizeWindowBounds(savedRaw, HARD_MIN_CHAT_BOUNDS);

  if (!saved) {
    const primary = displays[0]?.workArea;
    const effMin = effectiveMinBounds(primary);
    return {
      width: primary
        ? Math.max(
            effMin.minWidth,
            Math.min(DEFAULT_CHAT_BOUNDS.width, primary.width),
          )
        : DEFAULT_CHAT_BOUNDS.width,
      height: primary
        ? Math.max(
            effMin.minHeight,
            Math.min(DEFAULT_CHAT_BOUNDS.height, primary.height),
          )
        : DEFAULT_CHAT_BOUNDS.height,
      minWidth: effMin.minWidth,
      minHeight: effMin.minHeight,
      maximized: false,
      restored: false,
    };
  }

  if (displays.length === 0) {
    return {
      ...saved.normalBounds,
      minWidth: Math.min(MIN_CHAT_BOUNDS.minWidth, saved.normalBounds.width),
      minHeight: Math.min(MIN_CHAT_BOUNDS.minHeight, saved.normalBounds.height),
      maximized: saved.maximized,
      restored: true,
    };
  }

  let bestDisplay = null;
  let bestArea = 0;
  for (const d of displays) {
    const area = rectOverlapArea(saved.normalBounds, d.workArea);
    if (area > bestArea) {
      bestArea = area;
      bestDisplay = d;
    }
  }
  if (!bestDisplay && saved.displayId !== undefined) {
    bestDisplay = displays.find((d) => d.id === saved.displayId) || null;
  }
  if (!bestDisplay) bestDisplay = displays[0];

  const area = bestDisplay.workArea;
  const effMin = effectiveMinBounds(area);
  const width = Math.min(
    Math.max(saved.normalBounds.width, effMin.minWidth),
    Math.max(area.width, effMin.minWidth),
  );
  const height = Math.min(
    Math.max(saved.normalBounds.height, effMin.minHeight),
    Math.max(area.height, effMin.minHeight),
  );

  let x;
  let y;
  if (bestArea <= 0) {
    // 原显示器不可用或完全落出屏幕外：收拢并居中到目标工作区，避免窗体丢在屏外。
    x = area.x + Math.round(Math.max(0, area.width - width) / 2);
    y = area.y + Math.round(Math.max(0, area.height - height) / 2);
  } else {
    const minGrabX = Math.min(width, 160);
    const minVisibleY = Math.min(height, 64);
    const minX = area.x - (width - minGrabX);
    const maxX = area.x + area.width - minGrabX;
    const minY = area.y;
    const maxY = Math.max(area.y, area.y + area.height - minVisibleY);
    x = width >= area.width ? area.x : Math.min(Math.max(saved.normalBounds.x, minX), maxX);
    y = height >= area.height ? area.y : Math.min(Math.max(saved.normalBounds.y, minY), maxY);
  }

  return {
    x: Math.round(x),
    y: Math.round(y),
    width: Math.round(width),
    height: Math.round(height),
    minWidth: effMin.minWidth,
    minHeight: effMin.minHeight,
    maximized: saved.maximized,
    restored: true,
  };
}

function captureWindowBounds(win, screenApi) {
  if (!win || win.isDestroyed?.()) return null;
  const raw =
    typeof win.getNormalBounds === "function"
      ? win.getNormalBounds()
      : typeof win.getBounds === "function"
        ? win.getBounds()
        : null;
  if (!raw) return null;
  const maximized = Boolean(win.isMaximized?.());
  let minBounds = ABSOLUTE_MIN_CHAT_BOUNDS;
  let displayId;
  try {
    const matched = screenApi?.getDisplayMatching?.(raw);
    const normMatched = normalizeDisplay(matched);
    if (normMatched) minBounds = captureMinBounds(normMatched.workArea);
    if (matched && Number.isFinite(matched.id)) displayId = matched.id;
  } catch {}
  return sanitizeWindowBounds(
    {
      v: 1,
      normalBounds: raw,
      maximized,
      displayId,
    },
    minBounds,
  );
}

function sameWindowBounds(a, b) {
  if (!a || !b) return a === b;
  return (
    a.v === b.v &&
    a.maximized === b.maximized &&
    a.displayId === b.displayId &&
    a.normalBounds.x === b.normalBounds.x &&
    a.normalBounds.y === b.normalBounds.y &&
    a.normalBounds.width === b.normalBounds.width &&
    a.normalBounds.height === b.normalBounds.height
  );
}

module.exports = {
  ABSOLUTE_MIN_CHAT_BOUNDS,
  DEFAULT_CHAT_BOUNDS,
  HARD_MIN_CHAT_BOUNDS,
  MIN_CHAT_BOUNDS,
  captureMinBounds,
  captureWindowBounds,
  effectiveMinBounds,
  resolveInitialChatBounds,
  sameWindowBounds,
  sanitizeWindowBounds,
};

import {
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  useCallback,
  useRef,
  useState,
} from "react";
import {
  announceSpatialStatus,
  DirectionalPanPad,
  ZoomControlBar,
} from "@/components/ui/spatial-controls";
import { cn } from "@/lib/utils";

export type AvatarCropState = {
  x: number;
  y: number;
  zoom: number;
};

export type AvatarCropExportRect = {
  x: number;
  y: number;
  size: number;
};

export type AvatarCropHandle = {
  crop: () => AvatarCropExportRect;
};

export function computeAvatarBaseScale(
  naturalWidth: number,
  naturalHeight: number,
  frameSize: number,
): number {
  const safeW = Math.max(1, naturalWidth);
  const safeH = Math.max(1, naturalHeight);
  return Math.max(frameSize / safeW, frameSize / safeH);
}

export function clampAvatarCrop(
  state: AvatarCropState,
  naturalWidth: number,
  naturalHeight: number,
  frameSize: number,
  maxZoom = 4,
): AvatarCropState {
  const zoom = Math.min(maxZoom, Math.max(1, state.zoom));
  const scale = computeAvatarBaseScale(naturalWidth, naturalHeight, frameSize) * zoom;
  const maxX = Math.max(0, (naturalWidth * scale - frameSize) / 2);
  const maxY = Math.max(0, (naturalHeight * scale - frameSize) / 2);
  return {
    zoom,
    x: Math.min(maxX, Math.max(-maxX, state.x)),
    y: Math.min(maxY, Math.max(-maxY, state.y)),
  };
}

function tryCapturePointer(el: HTMLElement | null, pointerId: number) {
  if (!el || typeof el.setPointerCapture !== "function") return;
  try {
    el.setPointerCapture(pointerId);
  } catch {
    // 合成事件测试环境或部分触控设备未注册活动指针，安全忽略。
  }
}

export interface AvatarCropperProps {
  src: string;
  naturalWidth: number;
  naturalHeight: number;
  /** `square`（个人资料头像）或 `circle`（机器人头像，带外圈遮罩环）。 */
  shape?: "square" | "circle";
  /** 取景框核心边长（px）：square 默认 200，circle 默认 224。 */
  frameSize?: number;
  /** 舞台四周额外露出的可观察边距（px）：square 默认 0，circle 默认 28。 */
  padding?: number;
  maxZoom?: number;
  /** 受控裁剪状态（供 `ProfileDialog` 使用）。 */
  value?: AvatarCropState;
  onChange?: (next: AvatarCropState) => void;
  /** 命令式导出句柄（供 `AvatarPicker` 读取 `{ x, y, size }`）。 */
  cropHandleRef?: RefObject<AvatarCropHandle | null>;
  disabled?: boolean;
  className?: string;
  stageClassName?: string;
  stageTestId?: string;
  zoomTestId?: string;
  panTestIdPrefix?: string;
}

const KEY_STEP = 8;
const KEY_FAST_STEP = 24;
const BUTTON_PAN_STEP = 16;

/**
 * 共享无障碍头像裁剪器（统一 `ProfileDialog` 方形与 `AvatarPicker` 圆形裁剪体验）：
 * - 指针拖拽、滚轮与双指缩放；
 * - 键盘聚焦舞台（`role="application"` + `tabIndex={0}`）：方向键平移（`Shift` 加速）、`+`/`-` 缩放、`0` 重置；
 * - 下方自带单指针方向平移控制条与缩放步进条（所有按钮 ≥ 28×28px）；
 * - 边界到达与重置通过 `announceSpatialStatus` 以 polite 模式播报。
 */
export function AvatarCropper({
  src,
  naturalWidth,
  naturalHeight,
  shape = "square",
  frameSize = shape === "circle" ? 224 : 200,
  padding = shape === "circle" ? 28 : 0,
  maxZoom = 4,
  value,
  onChange,
  cropHandleRef,
  disabled = false,
  className,
  stageClassName,
  stageTestId,
  zoomTestId,
  panTestIdPrefix,
}: AvatarCropperProps) {
  const [internal, setInternal] = useState<AvatarCropState>({
    x: 0,
    y: 0,
    zoom: 1,
  });
  const current = value ?? internal;

  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const pinch = useRef<{ distance: number; zoom: number } | null>(null);

  const commit = useCallback(
    (nextRaw: AvatarCropState) => {
      const clamped = clampAvatarCrop(
        nextRaw,
        naturalWidth,
        naturalHeight,
        frameSize,
        maxZoom,
      );
      if (onChange) {
        onChange(clamped);
      } else {
        setInternal(clamped);
      }
      return clamped;
    },
    [frameSize, maxZoom, naturalHeight, naturalWidth, onChange],
  );

  const panBy = useCallback(
    (deltaX: number, deltaY: number, announceBoundary = false) => {
      if (disabled) return;
      const next = commit({
        ...current,
        x: current.x + deltaX,
        y: current.y + deltaY,
      });
      if (
        announceBoundary &&
        Math.abs(next.x - current.x) < 0.01 &&
        Math.abs(next.y - current.y) < 0.01
      ) {
        announceSpatialStatus("已到达裁剪边缘");
      }
    },
    [commit, current, disabled],
  );

  const zoomTo = useCallback(
    (nextZoomRaw: number, announceBoundary = false) => {
      if (disabled) return;
      const z = Math.min(maxZoom, Math.max(1, nextZoomRaw));
      const ratio = current.zoom > 0 ? z / current.zoom : 1;
      const next = commit({
        x: current.x * ratio,
        y: current.y * ratio,
        zoom: z,
      });
      if (announceBoundary && Math.abs(next.zoom - current.zoom) < 1e-4) {
        announceSpatialStatus(
          next.zoom <= 1 ? "已缩放到最小比例" : "已缩放到最大比例",
        );
      }
    },
    [commit, current, disabled, maxZoom],
  );

  const resetView = useCallback(() => {
    if (disabled) return;
    commit({ x: 0, y: 0, zoom: 1 });
    announceSpatialStatus("已重置头像取景位置和缩放");
  }, [commit, disabled]);

  const baseScale = computeAvatarBaseScale(
    naturalWidth,
    naturalHeight,
    frameSize,
  );
  const scale = baseScale * current.zoom;
  const imgWidth = naturalWidth * scale;
  const imgHeight = naturalHeight * scale;

  if (cropHandleRef) {
    cropHandleRef.current = {
      crop: () => {
        const size = frameSize / scale;
        const left = (imgWidth / 2 - current.x - frameSize / 2) / scale;
        const top = (imgHeight / 2 - current.y - frameSize / 2) / scale;
        return {
          x: Math.max(0, left),
          y: Math.max(0, top),
          size: Math.min(size, naturalWidth, naturalHeight),
        };
      },
    };
  }

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (disabled) return;
    const step = event.shiftKey ? KEY_FAST_STEP : KEY_STEP;
    switch (event.key) {
      case "ArrowLeft":
        event.preventDefault();
        panBy(step, 0, true);
        return;
      case "ArrowRight":
        event.preventDefault();
        panBy(-step, 0, true);
        return;
      case "ArrowUp":
        event.preventDefault();
        panBy(0, step, true);
        return;
      case "ArrowDown":
        event.preventDefault();
        panBy(0, -step, true);
        return;
      case "+":
      case "=":
        event.preventDefault();
        zoomTo(current.zoom + 0.2, true);
        return;
      case "-":
      case "_":
        event.preventDefault();
        zoomTo(current.zoom - 0.2, true);
        return;
      case "0":
        event.preventDefault();
        resetView();
        return;
      default:
        return;
    }
  };

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (disabled) return;
    tryCapturePointer(event.currentTarget, event.pointerId);
    pointers.current.set(event.pointerId, {
      x: event.clientX,
      y: event.clientY,
    });
    if (pointers.current.size === 2) {
      const [a, b] = [...pointers.current.values()];
      if (a && b) {
        pinch.current = {
          distance: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)),
          zoom: current.zoom,
        };
      }
    }
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (disabled) return;
    const last = pointers.current.get(event.pointerId);
    if (!last) return;
    pointers.current.set(event.pointerId, {
      x: event.clientX,
      y: event.clientY,
    });
    if (pointers.current.size === 2 && pinch.current) {
      const [a, b] = [...pointers.current.values()];
      if (a && b) {
        zoomTo(
          (pinch.current.zoom * Math.hypot(a.x - b.x, a.y - b.y)) /
            pinch.current.distance,
        );
      }
      return;
    }
    panBy(event.clientX - last.x, event.clientY - last.y);
  };

  const handlePointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    pointers.current.delete(event.pointerId);
    if (pointers.current.size < 2) pinch.current = null;
  };

  const handlePointerCancel = (event: ReactPointerEvent<HTMLDivElement>) => {
    pointers.current.delete(event.pointerId);
    pinch.current = null;
  };

  const stageSize = frameSize + padding * 2;
  const isAtDefault =
    Math.abs(current.x) < 0.01 &&
    Math.abs(current.y) < 0.01 &&
    Math.abs(current.zoom - 1) < 1e-4;
  const pctStyle = {
    "--pct": `${((current.zoom - 1) / (maxZoom - 1)) * 100}%`,
  } as CSSProperties;

  return (
    <div
      className={cn("grid justify-items-center gap-2.5", className)}
      data-slot="avatar-cropper"
    >
      <div
        aria-label="头像取景区域：拖动或方向键移动画面（Shift 加大步长），滚轮、滑杆或 + / − 键缩放，按 0 重置"
        className={cn(
          "relative overflow-hidden select-none touch-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-[var(--focus-line)]",
          stageClassName,
        )}
        data-testid={stageTestId}
        onKeyDown={handleKeyDown}
        onPointerCancel={handlePointerCancel}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onWheel={(event) => {
          if (disabled) return;
          zoomTo(current.zoom * Math.exp(-event.deltaY * 0.0015));
        }}
        role="application"
        style={{ width: stageSize, height: stageSize }}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: role=application 的裁剪舞台需要键盘焦点以响应方向键、缩放键与重置键
        tabIndex={0}
      >
        <img
          alt=""
          className={shape === "circle" ? "bot-ava-crop-img" : undefined}
          decoding="async"
          draggable={false}
          src={src}
          style={{
            width: imgWidth,
            height: imgHeight,
            transform: `translate(calc(-50% + ${current.x}px), calc(-50% + ${current.y}px))`,
          }}
        />
        {shape === "circle" ? (
          <span
            aria-hidden="true"
            className="bot-ava-crop-ring"
            style={{ width: frameSize, height: frameSize }}
          />
        ) : null}
      </div>

      <div className="flex w-full max-w-[296px] flex-col items-center gap-2">
        <DirectionalPanPad
          ariaLabel="调整头像取景位置"
          disabled={disabled}
          disableReset={isAtDefault}
          downLabel="向下移动头像"
          leftLabel="向左移动头像"
          onPan={(dx, dy) =>
            panBy(-dx * BUTTON_PAN_STEP, -dy * BUTTON_PAN_STEP, true)
          }
          onReset={resetView}
          resetLabel="重置头像取景"
          rightLabel="向右移动头像"
          testIdPrefix={panTestIdPrefix ?? "avatar-crop-pan"}
          upLabel="向上移动头像"
        />
        <ZoomControlBar
          buttonStep={0.25}
          className="w-full"
          disabled={disabled}
          max={maxZoom}
          min={1}
          onChange={(next) => zoomTo(next, true)}
          rangeClassName={
            shape === "circle" ? "bot-ava-range" : "appearance-range"
          }
          rangeStyle={pctStyle}
          sliderLabel="缩放头像"
          sliderTestId={zoomTestId}
          value={current.zoom}
          zoomInLabel="放大头像"
          zoomInTestId={
            panTestIdPrefix ? `${panTestIdPrefix}-zoom-in` : "avatar-crop-zoom-in"
          }
          zoomOutLabel="缩小头像"
          zoomOutTestId={
            panTestIdPrefix
              ? `${panTestIdPrefix}-zoom-out`
              : "avatar-crop-zoom-out"
          }
        />
      </div>
    </div>
  );
}

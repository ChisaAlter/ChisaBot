import {
  IconCheck,
  IconRefresh,
  IconUpload,
} from "@tabler/icons-react";
import {
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  useRef,
  useState,
} from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { GlassTabs } from "@/components/ui/liquid-glass";
import {
  announceSpatialStatus,
  DirectionalPanPad,
  SpatialStepper,
  ZoomControlBar,
} from "@/components/ui/spatial-controls";
import { useElementEvent, useExternalConnection, useResizeObserver, useWindowEvent } from "@/hooks";
import { useRetainedValue } from "@/lib/motion";
import {
  applyCropZoom,
  type CropHandle,
  centerCropAt,
  computeContainedImageBox,
  computeCropZoom,
  fitAspectCrop,
  MAX_WALLPAPER_CROP_ZOOM,
  moveCropRect,
  type NormalizedCropRect,
  resizeCropRect,
  resolveAspectRatio,
  toPixelCropRect,
  WALLPAPER_ASPECT_PRESETS,
  type WallpaperAspectPresetId,
} from "@/lib/wallpaper-crop";
import "./wallpaper-crop-dialog.css";

export type WallpaperCropSource = {
  blob: Blob;
  previewUrl: string;
  naturalWidth: number;
  naturalHeight: number;
  initialPreset?: WallpaperAspectPresetId;
  initialRect?: NormalizedCropRect;
  existingSourceDataUrl?: string;
};

type WallpaperCropDialogProps = {
  source: WallpaperCropSource | null;
  saving: boolean;
  onCancel: () => void;
  onReplaceFile: () => void;
  onApply: (payload: {
    rect: NormalizedCropRect;
    preset: WallpaperAspectPresetId;
  }) => Promise<void>;
};

const CROP_HANDLES: readonly CropHandle[] = [
  "nw",
  "n",
  "ne",
  "e",
  "se",
  "s",
  "sw",
  "w",
];

const HANDLE_LABELS: Record<CropHandle, string> = {
  nw: "调整左上角裁剪范围：拖动或按方向键调节（Shift 加大步长）",
  n: "调整上边缘裁剪范围：拖动或按方向键调节（Shift 加大步长）",
  ne: "调整右上角裁剪范围：拖动或按方向键调节（Shift 加大步长）",
  e: "调整右边缘裁剪范围：拖动或按方向键调节（Shift 加大步长）",
  se: "调整右下角裁剪范围：拖动或按方向键调节（Shift 加大步长）",
  s: "调整下边缘裁剪范围：拖动或按方向键调节（Shift 加大步长）",
  sw: "调整左下角裁剪范围：拖动或按方向键调节（Shift 加大步长）",
  w: "调整左边缘裁剪范围：拖动或按方向键调节（Shift 加大步长）",
};

const DEFAULT_STAGE_SIZE = { width: 560, height: 320 };

const rangeFillStyle = (
  value: number,
  min: number,
  max: number,
): CSSProperties =>
  ({ "--pct": `${((value - min) / (max - min)) * 100}%` }) as CSSProperties;

function readViewportSize(): { width: number; height: number } {
  if (typeof window === "undefined") return { width: 1280, height: 720 };
  return {
    width: window.innerWidth || 1280,
    height: window.innerHeight || 720,
  };
}

function tryCapturePointer(el: HTMLElement | null, pointerId: number) {
  if (!el || typeof el.setPointerCapture !== "function") return;
  try {
    el.setPointerCapture(pointerId);
  } catch {
    // 合成事件测试环境没有注册活动指针，跳过捕获不影响拖拽计算。
  }
}

type DragSession =
  | {
      kind: "move";
      startX: number;
      startY: number;
      startRect: NormalizedCropRect;
    }
  | {
      kind: "resize";
      handle: CropHandle;
      startX: number;
      startY: number;
      startRect: NormalizedCropRect;
    };

function WallpaperCropEditor({
  source,
  saving,
  onCancel,
  onReplaceFile,
  onApply,
}: {
  source: WallpaperCropSource;
  saving: boolean;
  onCancel: () => void;
  onReplaceFile: () => void;
  onApply: (payload: {
    rect: NormalizedCropRect;
    preset: WallpaperAspectPresetId;
  }) => Promise<void>;
}) {
  const [viewportSize, setViewportSize] = useState(readViewportSize);
  const [stageSize, setStageSize] = useState(DEFAULT_STAGE_SIZE);
  const [preset, setPreset] = useState<WallpaperAspectPresetId>(
    source.initialPreset ?? "screen",
  );
  const [rect, setRect] = useState<NormalizedCropRect>(() => {
    if (source.initialRect) return source.initialRect;
    const initPreset = source.initialPreset ?? "screen";
    const vp = readViewportSize();
    const ratio = resolveAspectRatio({
      preset: initPreset,
      imageWidth: source.naturalWidth,
      imageHeight: source.naturalHeight,
      viewportWidth: vp.width,
      viewportHeight: vp.height,
    });
    return fitAspectCrop({
      imageWidth: source.naturalWidth,
      imageHeight: source.naturalHeight,
      aspectRatio: ratio,
    });
  });
  const [dragging, setDragging] = useState(false);

  const stageRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<DragSession | null>(null);

  useWindowEvent("resize", () => setViewportSize(readViewportSize()));

  const syncStage = () => {
    const el = stageRef.current;
    if (!el) return;
    const w = el.clientWidth;
    const h = el.clientHeight;
    if (w > 0 && h > 0) {
      setStageSize((prev) =>
        prev.width === w && prev.height === h
          ? prev
          : { width: w, height: h },
      );
    }
  };
  useExternalConnection(true, syncStage);
  useResizeObserver(stageRef, syncStage);

  const aspectRatio = resolveAspectRatio({
    preset,
    imageWidth: source.naturalWidth,
    imageHeight: source.naturalHeight,
    viewportWidth: viewportSize.width,
    viewportHeight: viewportSize.height,
  });

  useElementEvent(
    stageRef,
    "wheel",
    (event) => {
      event.preventDefault();
      const factor = Math.exp(-event.deltaY * 0.0015);
      setRect((current) => {
        const currentZoom = computeCropZoom({
          rect: current,
          imageWidth: source.naturalWidth,
          imageHeight: source.naturalHeight,
          aspectRatio,
        });
        return applyCropZoom({
          rect: current,
          nextZoom: currentZoom * factor,
          imageWidth: source.naturalWidth,
          imageHeight: source.naturalHeight,
          aspectRatio,
        });
      });
    },
    { passive: false },
  );

  const handlePresetChange = (nextPreset: WallpaperAspectPresetId) => {
    setPreset(nextPreset);
    if (nextPreset === "free") return;
    if (nextPreset === "original") {
      setRect({ x: 0, y: 0, width: 1, height: 1 });
      return;
    }
    const nextRatio = resolveAspectRatio({
      preset: nextPreset,
      imageWidth: source.naturalWidth,
      imageHeight: source.naturalHeight,
      viewportWidth: viewportSize.width,
      viewportHeight: viewportSize.height,
    });
    setRect((current) =>
      fitAspectCrop({
        imageWidth: source.naturalWidth,
        imageHeight: source.naturalHeight,
        aspectRatio: nextRatio,
        center: {
          x: current.x + current.width / 2,
          y: current.y + current.height / 2,
        },
      }),
    );
  };

  const imageBox = computeContainedImageBox({
    stageWidth: stageSize.width,
    stageHeight: stageSize.height,
    imageWidth: source.naturalWidth,
    imageHeight: source.naturalHeight,
  });

  const zoom = computeCropZoom({
    rect,
    imageWidth: source.naturalWidth,
    imageHeight: source.naturalHeight,
    aspectRatio,
  });

  const pixelCrop = toPixelCropRect(
    rect,
    source.naturalWidth,
    source.naturalHeight,
  );

  const isSameRect = (a: NormalizedCropRect, b: NormalizedCropRect) =>
    Math.abs(a.x - b.x) < 1e-5 &&
    Math.abs(a.y - b.y) < 1e-5 &&
    Math.abs(a.width - b.width) < 1e-5 &&
    Math.abs(a.height - b.height) < 1e-5;

  const zoomTo = (nextZoom: number) => {
    setRect((current) => {
      const next = applyCropZoom({
        rect: current,
        nextZoom,
        imageWidth: source.naturalWidth,
        imageHeight: source.naturalHeight,
        aspectRatio,
      });
      if (isSameRect(current, next)) {
        announceSpatialStatus("已到达缩放边界");
      }
      return next;
    });
  };

  const panBy = (dxNorm: number, dyNorm: number) => {
    setRect((current) => {
      const next = moveCropRect(current, dxNorm, dyNorm);
      if (isSameRect(current, next)) {
        announceSpatialStatus("已到达裁剪边缘");
      }
      return next;
    });
  };

  const resizeByHandle = (
    handle: CropHandle,
    dxNorm: number,
    dyNorm: number,
  ) => {
    setRect((current) => {
      const next = resizeCropRect({
        startRect: current,
        handle,
        dxNorm,
        dyNorm,
        imageWidth: source.naturalWidth,
        imageHeight: source.naturalHeight,
        aspectRatio,
      });
      if (isSameRect(current, next)) {
        announceSpatialStatus("已到达裁剪尺寸边界");
      }
      return next;
    });
  };

  const handleReset = () => {
    if (preset === "free" || preset === "original") {
      setRect({ x: 0, y: 0, width: 1, height: 1 });
      announceSpatialStatus("已重置壁纸裁剪范围");
      return;
    }
    setRect(
      fitAspectCrop({
        imageWidth: source.naturalWidth,
        imageHeight: source.naturalHeight,
        aspectRatio,
      }),
    );
    announceSpatialStatus("已重置壁纸裁剪范围");
  };

  const handleStagePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (saving || event.button > 0) return;
    const stageEl = stageRef.current;
    if (!stageEl) return;
    stageEl.focus();
    const stageRect = stageEl.getBoundingClientRect();
    const relX = event.clientX - stageRect.left;
    const relY = event.clientY - stageRect.top;
    const cxNorm = (relX - imageBox.left) / Math.max(1, imageBox.width);
    const cyNorm = (relY - imageBox.top) / Math.max(1, imageBox.height);
    const centered = centerCropAt(rect, cxNorm, cyNorm);
    setRect(centered);
    dragRef.current = {
      kind: "move",
      startX: event.clientX,
      startY: event.clientY,
      startRect: centered,
    };
    setDragging(true);
    tryCapturePointer(stageEl, event.pointerId);
  };

  const handleCropBoxPointerDown = (
    event: ReactPointerEvent<HTMLDivElement>,
  ) => {
    if (saving || event.button > 0) return;
    event.stopPropagation();
    stageRef.current?.focus();
    dragRef.current = {
      kind: "move",
      startX: event.clientX,
      startY: event.clientY,
      startRect: rect,
    };
    setDragging(true);
    tryCapturePointer(stageRef.current, event.pointerId);
  };

  const handleResizePointerDown = (
    handle: CropHandle,
    event: ReactPointerEvent<HTMLButtonElement>,
  ) => {
    if (saving || event.button > 0) return;
    event.stopPropagation();
    stageRef.current?.focus();
    dragRef.current = {
      kind: "resize",
      handle,
      startX: event.clientX,
      startY: event.clientY,
      startRect: rect,
    };
    setDragging(true);
    tryCapturePointer(stageRef.current, event.pointerId);
  };

  const handleStagePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    const dxNorm = (event.clientX - drag.startX) / Math.max(1, imageBox.width);
    const dyNorm = (event.clientY - drag.startY) / Math.max(1, imageBox.height);
    if (drag.kind === "move") {
      setRect(moveCropRect(drag.startRect, dxNorm, dyNorm));
      return;
    }
    setRect(
      resizeCropRect({
        startRect: drag.startRect,
        handle: drag.handle,
        dxNorm,
        dyNorm,
        imageWidth: source.naturalWidth,
        imageHeight: source.naturalHeight,
        aspectRatio,
      }),
    );
  };

  const endDrag = () => {
    if (!dragRef.current) return;
    dragRef.current = null;
    setDragging(false);
  };

  const handleResizeKeyDown = (
    handle: CropHandle,
    event: ReactKeyboardEvent<HTMLButtonElement>,
  ) => {
    if (saving) return;
    const step = event.shiftKey ? 0.05 : 0.01;
    let dxNorm = 0;
    let dyNorm = 0;
    switch (event.key) {
      case "ArrowLeft":
        dxNorm = -step;
        break;
      case "ArrowRight":
        dxNorm = step;
        break;
      case "ArrowUp":
        dyNorm = -step;
        break;
      case "ArrowDown":
        dyNorm = step;
        break;
      default:
        return;
    }
    event.preventDefault();
    event.stopPropagation();
    resizeByHandle(handle, dxNorm, dyNorm);
  };

  const handleStageKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (saving) return;
    const step = event.shiftKey ? 0.05 : 0.01;
    switch (event.key) {
      case "ArrowLeft":
        event.preventDefault();
        panBy(-step, 0);
        return;
      case "ArrowRight":
        event.preventDefault();
        panBy(step, 0);
        return;
      case "ArrowUp":
        event.preventDefault();
        panBy(0, -step);
        return;
      case "ArrowDown":
        event.preventDefault();
        panBy(0, step);
        return;
      case "+":
      case "=":
        event.preventDefault();
        zoomTo(zoom + 0.2);
        return;
      case "-":
      case "_":
        event.preventDefault();
        zoomTo(zoom - 0.2);
        return;
      case "0":
        event.preventDefault();
        handleReset();
        return;
      default:
        return;
    }
  };

  const cropBoxStyle: CSSProperties = {
    left: imageBox.left + rect.x * imageBox.width,
    top: imageBox.top + rect.y * imageBox.height,
    width: rect.width * imageBox.width,
    height: rect.height * imageBox.height,
  };

  return (
    <>
      <DialogBody className="mt-1 gap-3">
        <GlassTabs<WallpaperAspectPresetId>
          ariaLabel="壁纸裁剪比例预设"
          className="wallpaper-crop-presets"
          disabled={saving}
          items={WALLPAPER_ASPECT_PRESETS.map((item) => ({
            value: item.id,
            label: item.label,
            testId: `wallpaper-crop-preset-${item.id}`,
          }))}
          onValueChange={handlePresetChange}
          role="radiogroup"
          size="sm"
          value={preset}
        />

        <div
          aria-label="壁纸裁剪区域：拖动选框或边缘手柄调整范围，支持方向键微调与滚轮缩放"
          className="wallpaper-crop-stage"
          data-dragging={dragging ? "true" : undefined}
          data-testid="wallpaper-crop-stage"
          onKeyDown={handleStageKeyDown}
          onPointerCancel={endDrag}
          onPointerDown={handleStagePointerDown}
          onPointerMove={handleStagePointerMove}
          onPointerUp={endDrag}
          ref={stageRef}
          role="application"
          // biome-ignore lint/a11y/noNoninteractiveTabindex: role=application 的裁剪舞台需要键盘焦点以响应方向键和缩放键
          tabIndex={0}
        >
          <img
            alt=""
            className="wallpaper-crop-img"
            draggable={false}
            src={source.previewUrl}
            style={{
              left: imageBox.left,
              top: imageBox.top,
              width: imageBox.width,
              height: imageBox.height,
            }}
          />
          <div
            className="wallpaper-crop-box"
            data-testid="wallpaper-crop-box"
            onPointerDown={handleCropBoxPointerDown}
            style={cropBoxStyle}
          >
            <div aria-hidden="true" className="wallpaper-crop-grid">
              <span className="wallpaper-crop-grid-v1" />
              <span className="wallpaper-crop-grid-v2" />
              <span className="wallpaper-crop-grid-h1" />
              <span className="wallpaper-crop-grid-h2" />
            </div>
            {CROP_HANDLES.map((handle) => (
              <button
                aria-label={HANDLE_LABELS[handle]}
                className={`wallpaper-crop-handle wallpaper-crop-handle-${handle}`}
                data-testid={`wallpaper-crop-handle-${handle}`}
                disabled={saving}
                key={handle}
                onKeyDown={(event) => handleResizeKeyDown(handle, event)}
                onPointerDown={(event) =>
                  handleResizePointerDown(handle, event)
                }
                tabIndex={0}
                type="button"
              />
            ))}
          </div>
        </div>

        <div className="wallpaper-crop-toolbar">
          <ZoomControlBar
            buttonStep={0.2}
            className="wallpaper-crop-zoom"
            disabled={saving}
            max={MAX_WALLPAPER_CROP_ZOOM}
            min={1}
            onChange={zoomTo}
            rangeClassName="appearance-range"
            rangeStyle={rangeFillStyle(zoom, 1, MAX_WALLPAPER_CROP_ZOOM)}
            sliderLabel="缩放裁剪范围"
            sliderTestId="wallpaper-crop-zoom"
            value={zoom}
            zoomInLabel="放大裁剪范围"
            zoomInTestId="wallpaper-crop-zoom-in"
            zoomOutLabel="缩小裁剪范围"
            zoomOutTestId="wallpaper-crop-zoom-out"
          />

          <div className="wallpaper-crop-meta">
            <span
              className="wallpaper-crop-dims"
              data-testid="wallpaper-crop-dimensions"
            >
              {`${pixelCrop.sw} × ${pixelCrop.sh} px`}
            </span>
            <Button
              data-testid="wallpaper-crop-reset"
              disabled={saving}
              onClick={handleReset}
              size="sm"
              type="button"
              variant="ghost"
            >
              <IconRefresh className="size-3.5" />
              {"重置"}
            </Button>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <DirectionalPanPad
            ariaLabel="单步移动裁剪选框"
            disabled={saving}
            downLabel="向下移动裁剪选框"
            leftLabel="向左移动裁剪选框"
            onPan={(dx, dy) => panBy(dx * 0.05, dy * 0.05)}
            onReset={handleReset}
            resetLabel="居中重置裁剪选框"
            rightLabel="向右移动裁剪选框"
            testIdPrefix="wallpaper-crop-pan"
            upLabel="向上移动裁剪选框"
          />
          {preset === "free" ? (
            <div className="flex flex-wrap items-center gap-3">
              <SpatialStepper
                decreaseLabel="减小裁剪宽度"
                decreaseTestId="wallpaper-crop-width-dec"
                disabled={saving}
                increaseLabel="增加裁剪宽度"
                increaseTestId="wallpaper-crop-width-inc"
                label="宽度"
                onDecrease={() => resizeByHandle("e", -0.05, 0)}
                onIncrease={() => resizeByHandle("e", 0.05, 0)}
              />
              <SpatialStepper
                decreaseLabel="减小裁剪高度"
                decreaseTestId="wallpaper-crop-height-dec"
                disabled={saving}
                increaseLabel="增加裁剪高度"
                increaseTestId="wallpaper-crop-height-inc"
                label="高度"
                onDecrease={() => resizeByHandle("s", 0, -0.05)}
                onIncrease={() => resizeByHandle("s", 0, 0.05)}
              />
            </div>
          ) : null}
        </div>

        <p className="wallpaper-crop-hint">
          {
            "支持拖动选框或四角手柄、聚焦后按方向键调节，也可用下方按钮单步移动与缩放"
          }
        </p>
      </DialogBody>

      <DialogFooter className="wallpaper-crop-foot mt-1">
        <Button
          data-testid="wallpaper-crop-replace"
          disabled={saving}
          onClick={onReplaceFile}
          size="sm"
          type="button"
          variant="ghost"
        >
          <IconUpload className="size-3.5" />
          {"换一张图片"}
        </Button>
        <div className="wallpaper-crop-foot-actions">
          <Button
            data-testid="wallpaper-crop-cancel"
            disabled={saving}
            onClick={onCancel}
            size="sm"
            type="button"
            variant="outline"
          >
            {"取消"}
          </Button>
          <Button
            data-testid="wallpaper-crop-apply"
            feedback={{
              pending: "处理中…",
              success: "已应用",
              error: "应用失败",
            }}
            loading={saving}
            onClick={() => void onApply({ rect, preset })}
            size="sm"
            type="button"
          >
            <IconCheck className="size-3.5" />
            {"应用壁纸"}
          </Button>
        </div>
      </DialogFooter>
    </>
  );
}

export function WallpaperCropDialog({
  source,
  saving,
  onCancel,
  onReplaceFile,
  onApply,
}: WallpaperCropDialogProps) {
  const retainedSource = useRetainedValue(source);
  return (
    <Dialog
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !saving) onCancel();
      }}
      open={Boolean(source)}
    >
      <DialogContent
        className="glass-modal max-w-2xl"
        data-testid="wallpaper-crop-dialog"
      >
        <DialogHeader>
          <DialogTitle>{"裁剪并设置壁纸"}</DialogTitle>
          <DialogDescription>
            {"按屏幕比例或自由框选壁纸显示区域，保留高清晰度细节"}
          </DialogDescription>
        </DialogHeader>
        {retainedSource ? (
          <WallpaperCropEditor
            key={retainedSource.previewUrl}
            onApply={onApply}
            onCancel={onCancel}
            onReplaceFile={onReplaceFile}
            saving={saving}
            source={retainedSource}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

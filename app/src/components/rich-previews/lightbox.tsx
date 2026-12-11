import {
  IconChevronLeft,
  IconChevronRight,
  IconDownload,
  IconPhotoOff,
  IconX,
  IconZoomIn,
  IconZoomOut,
} from "@tabler/icons-react";
import {
  type ReactNode,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { useImageLoadState, useInertRoot, useWindowEvent } from "@/hooks";
import { useSingleKeyShortcutsEnabled } from "@/lib/hotkeys/hotkey-preferences";
import { DURATION_MS, prefersReducedMotion } from "@/lib/motion";
import { cn } from "@/lib/utils";
import { imageUnavailableMessage } from "./image-state";

/**
 * 看大图（2026-10-13，聊天富预览；DESIGN.md §31）。
 *
 * 一组图片里的任意一张点开：深色玻璃遮罩 + 居中大图；左右箭头 / ←→ / 左右滑动切换，Esc 或点空白关闭；
 * 双击（双指缩放之外的手机上：双击）在 1× 和 2.5× 之间切，滚轮 / ＋－ 键缩放到 1–4×，放大后拖动平移；
 * 右上角下载、关闭。打开时焦点落在关闭键上，关闭后回到点开它的那个元素；背后页面不滚动。
 * 进场 220ms 淡入 + 轻微放大，出场 150ms 淡出；减少动态效果时只淡入淡出。
 */

export type LightboxImage = {
  src: string;
  alt?: string;
  name?: string;
  /** 可选显式下载地址（默认复用 src；`/api/chat-files/` 场景可传 `?download=1`）。 */
  downloadUrl?: string;
  /** 像素宽高（服务器给的，DESIGN.md §83.2）：单张图先按比例留框。 */
  width?: number;
  height?: number;
  /** 对话里画小图用的缩略图地址（`?w=` 档位）；没有就用 `src`。看大图始终用 `src`（原图）。 */
  thumb?: string;
};

const MIN_ZOOM = 1;
const MAX_ZOOM = 4;

const FOCUSABLE_SELECTOR =
  'button:not(:disabled), a[href]:not([aria-disabled="true"]), [tabindex]:not([tabindex="-1"]):not(:disabled)';

function isFocusableElementVisible(el: HTMLElement): boolean {
  if (el.hidden || el.getAttribute("aria-hidden") === "true") return false;
  if (typeof window === "undefined" || typeof getComputedStyle !== "function") {
    return true;
  }
  const style = getComputedStyle(el);
  return style.display !== "none" && style.visibility !== "hidden";
}

function isMacDesktop(): boolean {
  return (
    typeof document !== "undefined" &&
    document.documentElement?.dataset?.desktop === "darwin"
  );
}

function downloadNameOf(image: LightboxImage, index: number): string {
  if (image.name) return image.name;
  try {
    const last =
      new URL(image.src, location.href).pathname.split("/").pop() ?? "";
    if (/\.[a-z0-9]{2,5}$/i.test(last)) return decodeURIComponent(last);
  } catch {}
  return `图片-${index + 1}.jpg`;
}

export function Lightbox({
  images,
  startIndex = 0,
  onClose,
  unavailableFallback = "这张图片打不开了",
}: {
  images: readonly LightboxImage[];
  startIndex?: number;
  onClose: () => void;
  /** 图片加载失败且无文件名时的退化提示句（承接附件预览与多图画廊全部场景）。 */
  unavailableFallback?: string;
}) {
  const singleKeyShortcutsEnabled = useSingleKeyShortcutsEnabled();
  const [index, setIndex] = useState(() =>
    Math.min(Math.max(0, startIndex), Math.max(0, images.length - 1)),
  );
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [closing, setClosing] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const opener = useRef<Element | null>(null);
  const closeTimerRef = useRef<number | null>(null);
  const hasSwitched = useRef(false);
  const drag = useRef<{
    x: number;
    y: number;
    px: number;
    py: number;
    curX: number;
    curY: number;
    moved: boolean;
    id: number;
  } | null>(null);
  const lastTap = useRef(0);
  const justDragged = useRef(false);
  const count = images.length;
  const image = images[index];
  const {
    state: loadState,
    imgRef: bindLoadImgRef,
    onLoad: handleImgLoad,
    onError: handleImgError,
  } = useImageLoadState(image?.src ?? null);
  const setImgNode = useCallback(
    (node: HTMLImageElement | null) => {
      imgRef.current = node;
      bindLoadImgRef(node);
    },
    [bindLoadImgRef],
  );

  const close = useCallback(() => {
    if (closeTimerRef.current !== null) return;
    setClosing(true);
    const delay = prefersReducedMotion() ? 0 : DURATION_MS.exit;
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null;
      onClose();
    }, delay);
  }, [onClose]);

  const go = useCallback(
    (delta: number) => {
      if (count < 2) return;
      hasSwitched.current = true;
      setIndex((i) => (i + delta + count) % count);
      setZoom(1);
      setPan({ x: 0, y: 0 });
    },
    [count],
  );

  const zoomTo = useCallback((next: number) => {
    const z = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, next));
    setZoom(z);
    if (z === 1) setPan({ x: 0, y: 0 });
  }, []);

  useInertRoot(Boolean(image));

  useLayoutEffect(() => {
    opener.current = document.activeElement;
    closeRef.current?.focus({ preventScroll: true });
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      if (closeTimerRef.current !== null) {
        window.clearTimeout(closeTimerRef.current);
        closeTimerRef.current = null;
      }
      document.body.style.overflow = overflow;
      if (opener.current instanceof HTMLElement)
        opener.current.focus({ preventScroll: true });
    };
  }, []);

  useWindowEvent(
    "keydown",
    (event) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        close();
      } else if (event.key === "ArrowLeft") go(-1);
      else if (event.key === "ArrowRight") go(1);
      else if (
        singleKeyShortcutsEnabled &&
        (event.key === "+" || event.key === "=")
      )
        zoomTo(zoom + 0.5);
      else if (singleKeyShortcutsEnabled && event.key === "-")
        zoomTo(zoom - 0.5);
      else if (singleKeyShortcutsEnabled && event.key === "0") zoomTo(1);
      else if (event.key === "Tab") {
        // 焦点锁严格限定在当前灯箱内，并过滤掉 :disabled 与隐藏控件。
        const root = rootRef.current;
        const focusable = Array.from(
          root?.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR) ?? [],
        ).filter(isFocusableElementVisible);
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (!first || !last) return;
        const active = document.activeElement as HTMLElement | null;
        if (!active || !focusable.includes(active)) {
          event.preventDefault();
          (event.shiftKey ? last : first).focus();
        } else if (event.shiftKey && active === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && active === last) {
          event.preventDefault();
          first.focus();
        }
      }
    },
    true,
  );

  if (!image) return null;

  const onPointerDown = (event: React.PointerEvent) => {
    if (event.button !== 0) return;
    drag.current = {
      x: event.clientX,
      y: event.clientY,
      px: pan.x,
      py: pan.y,
      curX: pan.x,
      curY: pan.y,
      moved: false,
      id: event.pointerId,
    };
    // 只在放大后拖动平移时抓住指针并暂停 transition，松手后恢复平滑缩放。
    if (zoom > 1) {
      stageRef.current?.setAttribute("data-dragging", "");
      (event.currentTarget as HTMLElement).setPointerCapture?.(event.pointerId);
    }
  };
  const onPointerMove = (event: React.PointerEvent) => {
    const d = drag.current;
    if (!d || d.id !== event.pointerId) return;
    const dx = event.clientX - d.x;
    const dy = event.clientY - d.y;
    if (Math.abs(dx) + Math.abs(dy) > 6) d.moved = true;
    if (zoom > 1) {
      d.curX = d.px + dx;
      d.curY = d.py + dy;
      if (imgRef.current) {
        imgRef.current.style.transform = `translate(${d.curX}px, ${d.curY}px) scale(${zoom})`;
      }
    }
  };
  const finishDrag = () => {
    const d = drag.current;
    drag.current = null;
    stageRef.current?.removeAttribute("data-dragging");
    if (d && zoom > 1 && d.moved) {
      setPan({ x: d.curX, y: d.curY });
    }
    return d;
  };
  const onPointerUp = (event: React.PointerEvent) => {
    const d = finishDrag();
    if (!d) return;
    justDragged.current = d.moved;
    const dx = event.clientX - d.x;
    const dy = event.clientY - d.y;
    if (zoom === 1 && Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.4) {
      go(dx < 0 ? 1 : -1);
      return;
    }
    if (!d.moved) {
      const now = Date.now();
      if (now - lastTap.current < 300) {
        lastTap.current = 0;
        zoomTo(zoom > 1 ? 1 : 2.5);
      } else {
        lastTap.current = now;
      }
    }
  };

  const macDesktop = isMacDesktop();
  const downloadHref =
    image.downloadUrl ??
    (image.src.startsWith("/api/chat-files/")
      ? `${image.src}${image.src.includes("?") ? "&" : "?"}download=1`
      : image.src);

  return createPortal(
    // biome-ignore lint/a11y/useKeyWithClickEvents: 点遮罩关闭只是鼠标的捷径；键盘用 Esc（上面的 keydown）和关闭键
    <div
      aria-label={count > 1 ? `图片 ${index + 1} / ${count}` : "图片"}
      aria-modal="true"
      className="rp-lightbox"
      data-closing={closing || undefined}
      onClick={(event) => {
        if (event.target === event.currentTarget) close();
      }}
      ref={rootRef}
      role="dialog"
    >
      <div
        className="rp-lightbox-bar"
        style={
          macDesktop ? { paddingLeft: "84px", paddingRight: "84px" } : undefined
        }
      >
        <div className="rp-lightbox-bar-left">
          <button
            aria-label="关闭"
            className="rp-lb-btn rp-lb-close touch-target"
            onClick={close}
            ref={closeRef}
            style={{ border: "1px solid rgba(255, 255, 255, 0.32)" }}
            title="关闭（Esc）"
            type="button"
          >
            <IconX className="size-5" />
          </button>
        </div>
        <div className="rp-lightbox-bar-center">
          <span className="rp-lightbox-name">
            {image.name || image.alt || downloadNameOf(image, index)}
          </span>
        </div>
        <div className="rp-lightbox-actions">
          <button
            aria-label="缩小"
            className="rp-lb-btn rp-lb-zoom"
            disabled={zoom <= MIN_ZOOM}
            onClick={() => zoomTo(zoom - 0.5)}
            style={{ border: "1px solid rgba(255, 255, 255, 0.24)" }}
            title={singleKeyShortcutsEnabled ? "缩小（-）" : "缩小"}
            type="button"
          >
            <IconZoomOut className="size-4" />
          </button>
          <button
            aria-label="放大"
            className="rp-lb-btn rp-lb-zoom"
            disabled={zoom >= MAX_ZOOM}
            onClick={() => zoomTo(zoom + 0.5)}
            style={{ border: "1px solid rgba(255, 255, 255, 0.24)" }}
            title={singleKeyShortcutsEnabled ? "放大（+）" : "放大"}
            type="button"
          >
            <IconZoomIn className="size-4" />
          </button>
          <a
            aria-label="下载"
            className="rp-lb-btn rp-lb-download touch-target"
            download={downloadNameOf(image, index)}
            href={downloadHref}
            style={{ border: "1px solid rgba(255, 255, 255, 0.32)" }}
            title="下载"
          >
            <IconDownload className="size-4" />
            <span>{"下载"}</span>
          </a>
        </div>
      </div>
      {/* biome-ignore lint/a11y/noStaticElementInteractions: 拖动 / 滑动 / 双击缩放是指针手势；键盘有 ←→ ± 0 Esc */}
      {/* biome-ignore lint/a11y/useKeyWithClickEvents: 点击空白背景关闭仅为鼠标便捷入口，键盘关闭由 Esc 键和顶部关闭按钮承担 */}
      <div
        className="rp-lightbox-stage"
        data-load-state={loadState}
        data-zoomed={zoom > 1 || undefined}
        onClick={(event) => {
          if (justDragged.current) {
            justDragged.current = false;
            return;
          }
          if (event.target === event.currentTarget && zoom === 1) close();
        }}
        onPointerCancel={() => {
          finishDrag();
        }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onWheel={(event) => {
          if (Math.abs(event.deltaY) < 2) return;
          zoomTo(zoom * (event.deltaY < 0 ? 1.15 : 1 / 1.15));
        }}
        ref={stageRef}
      >
        {loadState === "failed" ? (
          <div
            className="rp-lightbox-failed flex flex-col items-center gap-3 p-6 text-center"
            data-testid="rp-lightbox-failed"
            role="alert"
          >
            <IconPhotoOff aria-hidden className="size-7 opacity-85" />
            <p className="m-0 max-w-full break-words [overflow-wrap:anywhere]">
              {imageUnavailableMessage([image.name], 1, unavailableFallback)}
            </p>
          </div>
        ) : (
          <>
            {loadState === "loading" ? (
              <span
                aria-live="polite"
                className="rp-lightbox-loading"
                data-testid="rp-lightbox-loading"
                role="status"
              >
                {"正在加载原图…"}
              </span>
            ) : null}
            <img
              alt={image.alt || image.name || "图片"}
              className={
                hasSwitched.current
                  ? "rp-lightbox-img ch-content-enter"
                  : "rp-lightbox-img"
              }
              decoding="async"
              draggable={false}
              key={image.src}
              onError={handleImgError}
              onLoad={handleImgLoad}
              ref={setImgNode}
              src={image.src}
              style={{
                transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
              }}
            />
          </>
        )}
      </div>
      {count > 1 ? (
        <>
          <button
            aria-label="上一张"
            className="rp-lb-nav rp-lb-prev"
            onClick={() => go(-1)}
            style={{ border: "1px solid rgba(255, 255, 255, 0.32)" }}
            title="上一张（←）"
            type="button"
          >
            <IconChevronLeft className="size-6" />
          </button>
          <button
            aria-label="下一张"
            className="rp-lb-nav rp-lb-next"
            onClick={() => go(1)}
            style={{ border: "1px solid rgba(255, 255, 255, 0.32)" }}
            title="下一张（→）"
            type="button"
          >
            <IconChevronRight className="size-6" />
          </button>
          <div className="rp-lightbox-foot">
            <span
              aria-atomic="true"
              aria-live="polite"
              className="rp-lightbox-count"
              role="status"
            >
              {`${index + 1} / ${count}`}
            </span>
            <div aria-hidden className="rp-lightbox-dots">
              {images.map((_, i) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: 仅作位置指示的装饰性分页圆点（aria-hidden），顺序固定且与索引一一对应
                <span data-active={i === index || undefined} key={i} />
              ))}
            </div>
          </div>
        </>
      ) : null}
    </div>,
    document.body,
  );
}

/**
 * 单图/附件触发式灯箱包装器：供用户上传图片缩略图等单图入口直接复用全站唯一 `Lightbox`，
 * 完整承接原 `AttachmentLightbox` 的所有场景（缩放、平移、下载、焦点锁、Esc 关闭、失败退化）。
 */
export function LightboxTrigger({
  url,
  filename,
  alt,
  unavailableFallback = "此附件不可用。",
  className,
  children,
}: {
  url: string;
  filename?: string;
  alt?: string;
  unavailableFallback?: string;
  className?: string;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const label = filename ?? alt ?? "附件";
  return (
    <>
      <button
        aria-label={`打开 ${label}`}
        className={cn(
          "block cursor-zoom-in overflow-hidden rounded-xl",
          className,
        )}
        onClick={() => setOpen(true)}
        type="button"
      >
        {children}
      </button>
      {open ? (
        <Lightbox
          images={[{ src: url, name: filename, alt: alt ?? filename }]}
          onClose={() => setOpen(false)}
          startIndex={0}
          unavailableFallback={unavailableFallback}
        />
      ) : null}
    </>
  );
}

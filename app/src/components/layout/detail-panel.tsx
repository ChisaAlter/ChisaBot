import { IconX } from "@tabler/icons-react";
import { useReducedMotion } from "motion/react";
import {
  type ReactNode,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { useTimeout } from "@/hooks";
import { useT } from "@/lib/i18n";
import { useRetainedValue } from "@/lib/motion";

/**
 * A main pane with details beside it when there is room, or in a sheet on narrow windows.
 *
 * The open/closed state belongs to the caller, in practice a search parameter, so opening a detail
 * is a real navigation: it survives a reload, it can be linked to, and Back closes it.
 *
 * The desktop pane commits its final layout width once (zero width-transition reflow) and animates
 * via GPU transform (`detail-panel-enter` / `detail-panel-exit`).
 */

const CLOSE_CLEANUP_MS = 200;
const DEFAULT_DETAIL_WIDTH = 400;
const MIN_MAIN_WIDTH = 400;

function DetailPanelPane({
  overlay,
  open,
  initialAnimate,
  onClose,
  onExited,
  title,
  detail,
  detailWidth,
}: {
  overlay: boolean;
  open: boolean;
  initialAnimate: boolean;
  onClose: () => void;
  onExited: () => void;
  title?: ReactNode;
  detail?: ReactNode;
  detailWidth: number;
}) {
  const t = useT();
  // Reduced motion drops slide motion and cleans up promptly on close.
  const shouldReduceMotion = useReducedMotion();
  const retainedDetail = useRetainedValue(open ? detail : null);
  const openRef = useRef(open);
  openRef.current = open;

  const finishClose = useCallback(() => {
    if (!openRef.current) onExited();
  }, [onExited]);

  // 兜底卸载：在无 CSS 动画（如 reduced-motion 或测试环境）下，收起后及时拆除 ResizeObserver。
  useTimeout(
    finishClose,
    open ? null : shouldReduceMotion && !overlay ? 0 : CLOSE_CLEANUP_MS,
    overlay ? "o" : "s",
  );

  if (overlay) {
    return (
      <Sheet
        open={open}
        onOpenChange={(next) => {
          if (!next) onClose();
        }}
        onOpenChangeComplete={(next) => {
          if (!next) finishClose();
        }}
      >
        <SheetContent
          className="detail-sheet gap-0"
          data-surface="elevated"
          style={{ width: `min(${detailWidth}px, 100vw)`, maxWidth: "100vw" }}
        >
          <SheetTitle className="h-12 shrink-0 px-4 pr-12 flex items-center">
            {title ?? t("detail.title")}
          </SheetTitle>
          <div className="flex-1 min-h-0 overflow-y-auto">{retainedDetail}</div>
        </SheetContent>
      </Sheet>
    );
  }

  const motionState = !open
    ? "closing"
    : initialAnimate && !shouldReduceMotion
      ? "opening"
      : undefined;

  return (
    <div
      className="h-full shrink-0 overflow-hidden"
      data-detail-motion={motionState}
      data-slot="detail-panel"
      style={{ width: detailWidth }}
    >
      <div
        className="detail-panel-inner flex h-full flex-col bg-[var(--chrome-bg)] border-l border-[var(--stage-border)]"
        onAnimationEnd={(event) => {
          if (event.target === event.currentTarget && !openRef.current) {
            finishClose();
          }
        }}
        style={{ width: detailWidth }}
      >
        {/* Rendered for the whole animation, so the way out is available immediately. */}
        <div className="detail-panel-head h-12 shrink-0 sticky top-0 flex flex-row items-center justify-between px-2 gap-2">
          <div className="flex min-w-0 w-full items-center gap-1.5">
            {title}
          </div>
          <div className="flex flex-row gap-1.5">
            <Button
              aria-label={t("detail.close")}
              onClick={onClose}
              variant="ghost"
              size="icon"
            >
              <IconX className="size-4.5" />
            </Button>
          </div>
        </div>
        {retainedDetail ? (
          <div className="flex-1 min-h-0 overflow-y-auto">{retainedDetail}</div>
        ) : null}
      </div>
    </div>
  );
}

export function DetailPanel({
  open,
  onClose,
  title,
  detail,
  detailWidth = DEFAULT_DETAIL_WIDTH,
  children,
}: {
  open: boolean;
  onClose: () => void;
  /** Rendered at the left of the detail pane's header row, beside the close button. */
  title?: ReactNode;
  detail?: ReactNode;
  /** Open width of the detail pane, in pixels. */
  detailWidth?: number;
  children: ReactNode;
}) {
  const container = useRef<HTMLDivElement>(null);
  const openedOnMount = useRef(open);
  // 关闭态零开销：未展开或退出动画完成后不挂 ResizeObserver、useReducedMotion、Sheet。
  const [paneMounted, setPaneMounted] = useState(open);
  if (open && !paneMounted) setPaneMounted(true);
  const [overlay, setOverlay] = useState(true);

  useLayoutEffect(() => {
    if (!paneMounted) return;
    const element = container.current;
    if (!element) return;
    const measure = (width: number) =>
      setOverlay(width < detailWidth + MIN_MAIN_WIDTH);
    measure(element.getBoundingClientRect().width);
    const observer = new ResizeObserver(([entry]) => {
      if (entry) measure(entry.contentRect.width);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [paneMounted, detailWidth]);

  const handleExited = useCallback(() => {
    openedOnMount.current = false;
    setPaneMounted(false);
  }, []);

  return (
    <div ref={container} className="relative flex h-full min-h-0">
      <div className="flex flex-1 min-w-0 flex-col">{children}</div>
      {paneMounted ? (
        <DetailPanelPane
          detail={detail}
          detailWidth={detailWidth}
          initialAnimate={!openedOnMount.current}
          onClose={onClose}
          onExited={handleExited}
          open={open}
          overlay={overlay}
          title={title}
        />
      ) : null}
    </div>
  );
}

import { useLayoutEffect, useRef } from "react";
import { cn } from "@/lib/utils";

function prefersReducedMotion(): boolean {
  if (
    typeof window === "undefined" ||
    typeof window.matchMedia !== "function"
  ) {
    return false;
  }
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/**
 * A box that opens and closes immediately in layout (zero multi-frame height animation,
 * zero synchronous `offsetHeight` read, zero ResizeObserver storm on `ComposerDock`) and
 * reveals its inner content with a compositor-only `translateY` + `opacity` transition.
 *
 * Closed means `height: 0` under `overflow-hidden` — visual only, not `display: none` —
 * matching callers' accessibility contracts (`RejectedFiles` unmounts its alert,
 * `AttachmentStrip` keeps its list mounted with `aria-hidden` while empty).
 */
export function Collapse({
  children,
  className,
  open,
}: {
  children: React.ReactNode;
  /** Classes for the content, not the outer clipping box. */
  className?: string;
  open: boolean;
}) {
  const innerRef = useRef<HTMLDivElement>(null);
  const prevOpenRef = useRef(open);

  useLayoutEffect(() => {
    const element = innerRef.current;
    const wasOpen = prevOpenRef.current;
    prevOpenRef.current = open;
    if (!element) return;
    if (!open) {
      delete element.dataset.reveal;
      return;
    }
    if (!wasOpen && !prefersReducedMotion()) {
      element.dataset.reveal = "true";
    } else {
      delete element.dataset.reveal;
    }
  }, [open]);

  return (
    <div
      className={cn("composer-collapse overflow-hidden", !open && "h-0")}
      data-open={open ? "true" : "false"}
    >
      <div className={cn("composer-collapse-inner", className)} ref={innerRef}>
        {children}
      </div>
    </div>
  );
}

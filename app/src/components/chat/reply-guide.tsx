import { IconArrowUp, IconListDetails } from "@tabler/icons-react";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { t, useT } from "@/lib/i18n";
import { cn } from "../../lib/utils";

export interface ReplyAnchorItem {
  id: string;
  label: string;
  level: 1 | 2 | 3 | "p";
  element: HTMLElement;
}

export interface ReplyGuideProps {
  /** 指向已提交长回复根容器，用于提取标题/段落锚点与判断视口高度。 */
  containerRef: RefObject<HTMLElement | null>;
  /** 仅在非流式（已提交）长文档流回复启用。 */
  enabled: boolean;
  /** 供单测覆盖视口判定（跳过 HappyDOM 零几何尺寸限制）。 */
  forceVisible?: boolean;
  className?: string;
}

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined") return false;
  if (
    typeof document !== "undefined" &&
    document.documentElement.getAttribute("data-a11y-motion") === "reduce"
  ) {
    return true;
  }
  if (typeof window.matchMedia === "function") {
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  }
  return false;
}

function clipAnchorText(raw: string, maxLen = 22): string {
  const clean = raw.replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1)}…`;
}

/**
 * 从长回复 DOM 中提取阅读目录锚点：
 * - 优先使用 `h1`–`h3` 标题并分配稳定锚点；
 * - 无标题时，降级提取正文段落（`p` / `blockquote` / `pre`）兜底跳转，不重复抓取折叠卡片内部文本。
 */
export function extractReplyAnchors(container: HTMLElement): ReplyAnchorItem[] {
  const headings = Array.from(
    container.querySelectorAll<HTMLElement>(
      ".chat-doc-flow [data-slot='bubble-content'] h1, .chat-doc-flow [data-slot='bubble-content'] h2, .chat-doc-flow [data-slot='bubble-content'] h3",
    ),
  );

  const items: ReplyAnchorItem[] = [];
  if (headings.length > 0) {
    for (let i = 0; i < headings.length; i++) {
      const el = headings[i];
      if (!el) continue;
      const label = clipAnchorText(el.textContent ?? "");
      if (!label) continue;
      const tag = el.tagName.toLowerCase();
      const level: 1 | 2 | 3 = tag === "h1" ? 1 : tag === "h2" ? 2 : 3;
      const id = el.id || `reply-anchor-h-${i}`;
      if (!el.id) el.id = id;
      items.push({ id, label, level, element: el });
    }
    if (items.length > 0) return items.slice(0, 12);
  }

  const paragraphs = Array.from(
    container.querySelectorAll<HTMLElement>(
      ".chat-doc-flow [data-slot='bubble-content'] p, .chat-doc-flow [data-slot='bubble-content'] blockquote, .chat-doc-flow [data-slot='bubble-content'] pre",
    ),
  );
  for (let i = 0; i < paragraphs.length; i++) {
    const el = paragraphs[i];
    if (!el) continue;
    const raw = el.textContent?.trim() ?? "";
    if (raw.length < 8) continue;
    const label =
      el.tagName.toLowerCase() === "pre"
        ? t("replyGuide.codeBlock")
        : clipAnchorText(raw, 20);
    const id = el.id || `reply-anchor-p-${i}`;
    if (!el.id) el.id = id;
    items.push({ id, label, level: "p", element: el });
    if (items.length >= 6) break;
  }
  return items;
}

function findScrollViewport(start: HTMLElement | null): HTMLElement | null {
  let node: HTMLElement | null = start?.parentElement ?? null;
  while (node) {
    if (node.getAttribute("data-slot") === "message-scroller-viewport") {
      return node;
    }
    const style = window.getComputedStyle(node);
    if (
      (style.overflowY === "auto" || style.overflowY === "scroll") &&
      node.scrollHeight > node.clientHeight + 24
    ) {
      return node;
    }
    node = node.parentElement;
  }
  return null;
}

function scrollTargetIntoViewport(
  target: HTMLElement,
  viewport: HTMLElement | null,
) {
  const behavior: ScrollBehavior = prefersReducedMotion() ? "auto" : "smooth";
  if (viewport) {
    const targetRect = target.getBoundingClientRect();
    const viewRect = viewport.getBoundingClientRect();
    const top = Math.max(
      0,
      viewport.scrollTop + (targetRect.top - viewRect.top) - 12,
    );
    if (typeof viewport.scrollTo === "function") {
      viewport.scrollTo({ top, behavior });
      return;
    }
    viewport.scrollTop = top;
    return;
  }
  if (typeof target.scrollIntoView === "function") {
    target.scrollIntoView({ block: "start", behavior });
  }
}

export function ReplyGuide({
  containerRef,
  enabled,
  forceVisible,
  className,
}: ReplyGuideProps) {
  useT();
  const [visible, setVisible] = useState(Boolean(forceVisible));
  const [open, setOpen] = useState(false);
  const [anchors, setAnchors] = useState<ReplyAnchorItem[]>([]);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const menuId = useId();

  const refreshState = useCallback(() => {
    const container = containerRef.current;
    if (!enabled || !container) {
      setVisible(false);
      setAnchors([]);
      return;
    }

    const nextAnchors = extractReplyAnchors(container);
    setAnchors(nextAnchors);

    if (forceVisible !== undefined) {
      setVisible(forceVisible);
      return;
    }

    const viewport = findScrollViewport(container);
    const viewHeight = viewport
      ? viewport.clientHeight
      : window.innerHeight || 0;
    if (viewHeight <= 0) {
      setVisible(false);
      return;
    }

    const containerRect = container.getBoundingClientRect();
    const viewTop = viewport ? viewport.getBoundingClientRect().top : 0;
    const exceedsViewport = containerRect.height > viewHeight;
    const scrolledPastTop = containerRect.top < viewTop - 16;
    const stillVisibleInViewport = containerRect.bottom > viewTop + 56;

    setVisible(exceedsViewport && scrolledPastTop && stillVisibleInViewport);
  }, [containerRef, enabled, forceVisible]);

  useEffect(() => {
    if (!enabled) {
      setVisible(false);
      setOpen(false);
      return;
    }

    refreshState();

    const container = containerRef.current;
    const viewport = findScrollViewport(container);
    const scrollTarget: EventTarget = viewport ?? window;
    let rafId = 0;

    const onScrollOrResize = () => {
      if (rafId) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = 0;
        refreshState();
      });
    };

    scrollTarget.addEventListener("scroll", onScrollOrResize, {
      passive: true,
    });
    window.addEventListener("resize", onScrollOrResize, { passive: true });

    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      scrollTarget.removeEventListener("scroll", onScrollOrResize);
      window.removeEventListener("resize", onScrollOrResize);
    };
  }, [containerRef, enabled, refreshState]);

  useEffect(() => {
    if (!open) return;

    const firstItem =
      menuRef.current?.querySelector<HTMLButtonElement>("[role='menuitem']");
    firstItem?.focus();

    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (
        menuRef.current?.contains(target) ||
        triggerRef.current?.contains(target)
      ) {
        return;
      }
      setOpen(false);
    };

    document.addEventListener("pointerdown", onPointerDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
    };
  }, [open]);

  if (!enabled || !visible) return null;

  const handleBackToTop = () => {
    const container = containerRef.current;
    if (!container) return;
    scrollTargetIntoViewport(container, findScrollViewport(container));
    setOpen(false);
  };

  const handleJumpAnchor = (item: ReplyAnchorItem) => {
    const container = containerRef.current;
    scrollTargetIntoViewport(item.element, findScrollViewport(container));
    setOpen(false);
    triggerRef.current?.focus();
  };

  const handleMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const items = Array.from(
      menuRef.current?.querySelectorAll<HTMLButtonElement>(
        "[role='menuitem']",
      ) ?? [],
    );
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      triggerRef.current?.focus();
      return;
    }
    if (items.length === 0) return;

    const currentIndex =
      document.activeElement instanceof HTMLButtonElement
        ? items.indexOf(document.activeElement)
        : -1;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      const next = items[(currentIndex + 1 + items.length) % items.length];
      next?.focus();
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      const prev = items[(currentIndex - 1 + items.length) % items.length];
      prev?.focus();
    } else if (event.key === "Home") {
      event.preventDefault();
      items[0]?.focus();
    } else if (event.key === "End") {
      event.preventDefault();
      items[items.length - 1]?.focus();
    }
  };

  const handleTriggerKeyDown = (
    event: ReactKeyboardEvent<HTMLButtonElement>,
  ) => {
    if (event.key === "Escape" && open) {
      event.preventDefault();
      setOpen(false);
      triggerRef.current?.focus();
    }
  };

  return (
    <div
      className={cn("reply-guide-anchor", className)}
      data-testid="reply-guide"
    >
      <div className="reply-guide-bar">
        <div className="reply-guide-capsule" data-surface="elevated">
          <button
            className="reply-guide-btn"
            onClick={handleBackToTop}
            type="button"
          >
            <IconArrowUp aria-hidden="true" className="h-3 w-3 shrink-0" />
            <span>{t("replyGuide.backToTop")}</span>
          </button>
          {anchors.length > 0 ? (
            <>
              <span aria-hidden="true" className="reply-guide-sep" />
              <button
                aria-controls={menuId}
                aria-expanded={open}
                aria-haspopup="menu"
                className="reply-guide-btn"
                onClick={() => setOpen((prev) => !prev)}
                onKeyDown={handleTriggerKeyDown}
                ref={triggerRef}
                type="button"
              >
                <IconListDetails
                  aria-hidden="true"
                  className="h-3 w-3 shrink-0"
                />
                <span>{t("replyGuide.toc", { count: anchors.length })}</span>
              </button>
            </>
          ) : null}
        </div>
        {open && anchors.length > 0 ? (
          <div
            aria-label={t("replyGuide.tocAria")}
            className="reply-guide-popover"
            data-surface="elevated"
            id={menuId}
            onKeyDown={handleMenuKeyDown}
            ref={menuRef}
            role="menu"
          >
            {anchors.map((item) => (
              <button
                className="reply-guide-item"
                data-level={String(item.level)}
                key={item.id}
                onClick={() => handleJumpAnchor(item)}
                role="menuitem"
                type="button"
              >
                {item.label}
              </button>
            ))}
          </div>
        ) : null}
      </div>
    </div>
  );
}

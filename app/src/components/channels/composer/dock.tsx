import { IconArrowsMaximize, IconRefresh } from "@tabler/icons-react";
import {
  type CSSProperties,
  createContext,
  type PointerEvent,
  type ReactNode,
  type Ref,
  type RefObject,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { measureViewportScrollbarGutters } from "@/components/ui/message-scroller";
import {
  announceSpatialStatus,
  SpatialStepper,
} from "@/components/ui/spatial-controls";
import { useExternalConnection } from "@/hooks";
import { useKeptVisibility } from "@/lib/kept-visible";
import { useCoarsePointer } from "@/lib/use-coarse-pointer";
import {
  applyDockDrag,
  COMPOSER_INSET_REQUEST_EVENT,
  COMPOSER_INSET_SYNC_EVENT,
  type ComposerShape,
  clampDockRect,
  computeHandlesOverlayBounds,
  DOCK_BOTTOM_SCRIM_MAX_B,
  DOCK_MIN_B,
  DOCK_MIN_H,
  DOCK_MIN_W,
  type DockDir,
  type DockRect,
  dockModeForPane,
  dockRectToEntry,
  measureVisibleDockStartRect,
  resolveDockRect,
} from "./dock-geometry";
import {
  readDockPrefs,
  resetDockModePref,
  saveDockModePref,
} from "./dock-prefs";

const DIRS: readonly DockDir[] = ["n", "e", "s", "w", "ne", "nw", "se", "sw"];
const NARROW_DOCK_QUERY = "(max-width: 767px)";
const DOCK_TRIGGER_SIZE = 28;
const DOCK_TRIGGER_GAP = 8;
/** Minimum symmetric gutter on desktop (>= 768px) undocked composer so the dock layout trigger always sits inline beside the pill. */
const DOCK_TRIGGER_GUTTER = DOCK_TRIGGER_SIZE + DOCK_TRIGGER_GAP + 12;

function narrowDockMediaQuery(): MediaQueryList | undefined {
  if (
    typeof window === "undefined" ||
    typeof window.matchMedia !== "function"
  ) {
    return undefined;
  }
  return window.matchMedia(NARROW_DOCK_QUERY);
}

function subscribeNarrowDock(listener: () => void) {
  const query = narrowDockMediaQuery();
  query?.addEventListener?.("change", listener);
  return () => query?.removeEventListener?.("change", listener);
}

function useNarrowDockViewport(): boolean {
  return useSyncExternalStore(
    subscribeNarrowDock,
    () => narrowDockMediaQuery()?.matches === true,
    () => false,
  );
}

type ComposerDockShapeContextValue = {
  reportShape: (shape: ComposerShape) => void;
};

export const ComposerDockShapeContext =
  createContext<ComposerDockShapeContextValue | null>(null);

export function useReportComposerShape(): (shape: ComposerShape) => void {
  const ctx = useContext(ComposerDockShapeContext);
  return useCallback(
    (shape: ComposerShape) => {
      ctx?.reportShape(shape);
    },
    [ctx],
  );
}

function paneOf(box: HTMLElement | null): HTMLElement | null {
  return (
    (box?.offsetParent as HTMLElement | null) ?? box?.parentElement ?? null
  );
}

function visibleFrameOf(box: HTMLElement): HTMLElement {
  const candidate =
    box.querySelector<HTMLElement>(".composer-frame") ??
    box.querySelector<HTMLElement>(".glass-composer");
  if (candidate) {
    const rect = candidate.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) return candidate;
  }
  return box;
}

function syncDockedBottomScrim(
  box: HTMLDivElement,
  rect: DockRect | null,
  paneW: number,
) {
  if (rect !== null && rect.b <= DOCK_BOTTOM_SCRIM_MAX_B) {
    const scrimRight = Math.max(0, Math.round(paneW - rect.x - rect.w));
    box.dataset.bottomScrim = "true";
    box.style.setProperty("--dock-scrim-left", `${Math.round(rect.x)}px`);
    box.style.setProperty("--dock-scrim-right", `${scrimRight}px`);
    box.style.setProperty("--dock-scrim-bottom", `${Math.round(rect.b)}px`);
    return;
  }
  delete box.dataset.bottomScrim;
  box.style.removeProperty("--dock-scrim-left");
  box.style.removeProperty("--dock-scrim-right");
  box.style.removeProperty("--dock-scrim-bottom");
}

function applyDockStyle(
  box: HTMLDivElement,
  rect: DockRect | null,
  pill: boolean,
  paneW?: number,
) {
  if (!rect) {
    delete box.dataset.docked;
    delete box.dataset.sized;
    syncDockedBottomScrim(box, null, 0);
    box.style.left = "";
    box.style.bottom = "";
    box.style.width = "";
    box.style.height = "";
    box.style.right = "";
    box.style.top = "";
    box.style.margin = "";
    box.style.maxWidth = "";
    box.style.padding = "";
    return;
  }
  const effectiveH = pill ? null : rect.h;
  box.dataset.docked = "true";
  if (effectiveH !== null) box.dataset.sized = "true";
  else delete box.dataset.sized;
  box.style.left = `${rect.x}px`;
  box.style.bottom = `${rect.b}px`;
  box.style.width = `${rect.w}px`;
  box.style.height = effectiveH !== null ? `${effectiveH}px` : "auto";
  box.style.right = "auto";
  box.style.top = "auto";
  box.style.margin = "0px";
  box.style.maxWidth = "none";
  box.style.padding = "0px";
  const resolvedPaneW =
    paneW ?? paneOf(box)?.getBoundingClientRect().width ?? rect.x + rect.w;
  syncDockedBottomScrim(box, rect, resolvedPaneW);
}

/**
 * 悬浮输入框底座：
 * - `.chat-dock-handles` 与起拖矩形测量绑定到 `.composer-frame` 真实可见框体，消除宽屏把手悬空与起拖跳全屏宽；
 * - `ResizeObserver` 监听 `.chat-composer-box`（含 `ParallelTaskStrip` 展开态）动态写入 `--dock-h` 与
 *   `--chat-composer-h`，废除 `clip-path: inset(...)` 硬切与隐藏态 `bottomPill` 50px 死占位，空闲贴底净空收敛至 24px。
 */
export function ComposerDock({
  dockRef,
  shape: shapeProp,
  children,
}: {
  dockRef?: Ref<HTMLDivElement>;
  /** 显式传入输入栏形态；缺省时自动接收子级 ComposerShell 上报或回退读取 DOM。 */
  shape?: ComposerShape;
  children: ReactNode;
}) {
  const boxRef = useRef<HTMLDivElement | null>(null);
  const handlesRef = useRef<HTMLDivElement | null>(null);
  const triggerWrapRef = useRef<HTMLDivElement | null>(null);
  const [rect, setRect] = useState<DockRect | null>(null);
  const rectRef = useRef(rect);
  rectRef.current = rect;
  const [reportedShape, setReportedShape] = useState<ComposerShape | null>(null);
  const [domPill, setDomPill] = useState(false);

  const effectiveShape: ComposerShape =
    shapeProp ?? reportedShape ?? (domPill ? "pill" : "card");
  const pill = effectiveShape === "pill";
  const pillRef = useRef(pill);
  pillRef.current = pill;

  const coarse = useCoarsePointer();
  const narrowViewport = useNarrowDockViewport();
  const keptVisibility = useKeptVisibility();
  const dockDisabled = coarse || narrowViewport;
  const dockDisabledRef = useRef(dockDisabled);
  dockDisabledRef.current = dockDisabled;
  const lastInsetRef = useRef<number | null>(null);
  const lastScrollbarLeftWRef = useRef<number | null>(null);
  const lastScrollbarRightWRef = useRef<number | null>(null);
  const lastBottomPillCenterXRef = useRef<number | null>(null);
  const appliedScrollPadRef = useRef<HTMLElement | null>(null);
  const appliedBottomPillRef = useRef<HTMLElement | null>(null);
  const appliedViewportRef = useRef<HTMLElement | null>(null);
  const scheduleSyncRef = useRef<() => void>(() => {});
  const drag = useRef<{
    dir: DockDir;
    px: number;
    py: number;
    start: DockRect;
    current: DockRect;
    moved: boolean;
    contentH: number;
    paneW: number;
    paneH: number;
  } | null>(null);

  const reportShape = useCallback((next: ComposerShape) => {
    setReportedShape((prev) => (prev === next ? prev : next));
    scheduleSyncRef.current();
  }, []);

  const shapeContextValue = useMemo(
    () => ({ reportShape }),
    [reportShape],
  );

  const setRefs = useCallback(
    (el: HTMLDivElement | null) => {
      boxRef.current = el;
      if (typeof dockRef === "function") {
        dockRef(el);
      } else if (dockRef) {
        (dockRef as RefObject<HTMLDivElement | null>).current = el;
      }
    },
    [dockRef],
  );

  const syncHandlesToVisibleFrame = useCallback(
    (box: HTMLDivElement, paneRect?: DOMRect) => {
      const handles = handlesRef.current;
      const triggerWrap = triggerWrapRef.current;
      if (!handles && !triggerWrap) return;
      const frame = visibleFrameOf(box);
      const frameRect = frame.getBoundingClientRect();
      const boxRect = box.getBoundingClientRect();
      const bounds = computeHandlesOverlayBounds(frameRect, boxRect);
      if (handles) {
        if (!bounds) {
          handles.style.left = "";
          handles.style.top = "";
          handles.style.width = "";
          handles.style.height = "";
          handles.style.right = "";
          handles.style.bottom = "";
        } else {
          handles.style.left = `${bounds.left}px`;
          handles.style.top = `${bounds.top}px`;
          handles.style.width = `${bounds.width}px`;
          handles.style.height = `${bounds.height}px`;
          handles.style.right = "auto";
          handles.style.bottom = "auto";
        }
      }
      if (triggerWrap) {
        if (!bounds) {
          triggerWrap.style.left = "";
          triggerWrap.style.top = "";
          triggerWrap.style.right = "";
          triggerWrap.style.bottom = "";
        } else {
          const rightGutter = paneRect
            ? paneRect.right - frameRect.right
            : boxRect.right - frameRect.right;
          if (rightGutter >= DOCK_TRIGGER_SIZE + DOCK_TRIGGER_GAP + 4) {
            const offsetY = Math.max(
              0,
              Math.min(
                10,
                Math.round((frameRect.height - DOCK_TRIGGER_SIZE) / 2),
              ),
            );
            triggerWrap.style.left = `${Math.round(bounds.left + bounds.width + DOCK_TRIGGER_GAP)}px`;
            triggerWrap.style.top = `${Math.round(bounds.top + offsetY)}px`;
          } else {
            // Docked full-width fallback: place above the entire composer box so it never collides with ModelSetupHint above .composer-frame.
            triggerWrap.style.left = `${Math.round(bounds.left + bounds.width - DOCK_TRIGGER_SIZE)}px`;
            triggerWrap.style.top = `${Math.round(Math.min(bounds.top, 0) - DOCK_TRIGGER_SIZE - 6)}px`;
          }
          triggerWrap.style.right = "auto";
          triggerWrap.style.bottom = "auto";
        }
      }
    },
    [],
  );

  const syncInset = useCallback(() => {
    const box = boxRef.current;
    const pane = paneOf(box);
    if (!box || !pane) return;
    if (
      pane.closest<HTMLElement>('[data-testid="kept-page"]')?.dataset
        .visible === "false"
    ) {
      return;
    }
    const paneRect = pane.getBoundingClientRect();
    syncHandlesToVisibleFrame(box, paneRect);
    // 内容顶边与左右边界 = box 内所有可见子节点极值（含 ParallelTaskStrip 展开态、提示卡、附件条与表单），
    // 把手层不计入；composer-frame 本身占满框，要取它里面的内容。
    let top = paneRect.bottom;
    let left = paneRect.right;
    let right = paneRect.left;
    let hasContentRect = false;
    const visit = (el: Element) => {
      const r = el.getBoundingClientRect();
      if (
        !Number.isFinite(r.top) ||
        !Number.isFinite(r.bottom) ||
        r.bottom <= r.top ||
        r.width <= 0
      ) {
        return;
      }
      top = Math.min(top, r.top);
      if (
        Number.isFinite(r.left) &&
        Number.isFinite(r.right) &&
        r.right > r.left
      ) {
        left = Math.min(left, r.left);
        right = Math.max(right, r.right);
      }
      hasContentRect = true;
    };
    for (const child of Array.from(box.children)) {
      if (
        (child as HTMLElement).dataset.dockHandles !== undefined ||
        (child as HTMLElement).dataset.dockLayoutTrigger !== undefined
      ) {
        continue;
      }
      if (child.classList.contains("composer-frame")) {
        for (const inner of Array.from(child.children)) visit(inner);
      } else {
        visit(child);
      }
    }
    const nextInset = hasContentRect
      ? Math.max(0, Math.round(paneRect.bottom - top))
      : 0;
    const scrollPad =
      appliedScrollPadRef.current?.isConnected &&
      appliedScrollPadRef.current.classList.contains("chat-scroll-pad") &&
      pane.contains(appliedScrollPadRef.current)
        ? appliedScrollPadRef.current
        : pane.querySelector<HTMLElement>(".chat-scroll-pad");
    const bottomPill =
      appliedBottomPillRef.current?.isConnected &&
      appliedBottomPillRef.current.classList.contains("chat-bottom-pill") &&
      pane.contains(appliedBottomPillRef.current)
        ? appliedBottomPillRef.current
        : pane.querySelector<HTMLElement>(".chat-bottom-pill");
    const viewport =
      appliedViewportRef.current?.isConnected &&
      appliedViewportRef.current.getAttribute("data-slot") ===
        "message-scroller-viewport" &&
      pane.contains(appliedViewportRef.current)
        ? appliedViewportRef.current
        : pane.querySelector<HTMLElement>(
            '[data-slot="message-scroller-viewport"]',
          );
    const { left: scrollbarLeftW, right: scrollbarRightW } =
      measureViewportScrollbarGutters(viewport);
    const pillOriginLeft =
      bottomPill?.offsetParent instanceof HTMLElement
        ? bottomPill.offsetParent.getBoundingClientRect().left
        : paneRect.left;
    const nextCenterX =
      box.dataset.docked === "true" &&
      paneRect.width > 520 &&
      hasContentRect &&
      right > left
        ? Math.round((left + right) / 2 - pillOriginLeft)
        : null;
    if (
      lastInsetRef.current === nextInset &&
      lastScrollbarLeftWRef.current === scrollbarLeftW &&
      lastScrollbarRightWRef.current === scrollbarRightW &&
      lastBottomPillCenterXRef.current === nextCenterX &&
      appliedScrollPadRef.current === scrollPad &&
      appliedBottomPillRef.current === bottomPill &&
      appliedViewportRef.current === viewport
    ) {
      if (!drag.current) {
        syncDockedBottomScrim(box, rectRef.current, paneRect.width);
      }
      return;
    }
    lastInsetRef.current = nextInset;
    lastScrollbarLeftWRef.current = scrollbarLeftW;
    lastScrollbarRightWRef.current = scrollbarRightW;
    lastBottomPillCenterXRef.current = nextCenterX;

    // 同步写到自身，方便同层定位读取；绝不写到包裹数千消息的 pane 上（防全树 RecalcStyle）。
    box.style.setProperty("--dock-h", `${nextInset}px`);
    box.style.setProperty("--chat-composer-h", `${nextInset}px`);
    box.style.setProperty("--chat-scrollbar-left-w", `${scrollbarLeftW}px`);
    box.style.setProperty("--chat-scrollbar-right-w", `${scrollbarRightW}px`);
    if (!drag.current) {
      syncDockedBottomScrim(box, rectRef.current, paneRect.width);
    }

    if (
      appliedScrollPadRef.current &&
      appliedScrollPadRef.current !== scrollPad
    ) {
      appliedScrollPadRef.current.style.removeProperty("padding-bottom");
      appliedScrollPadRef.current.style.removeProperty("--dock-h");
      appliedScrollPadRef.current.style.removeProperty("--chat-composer-h");
    }
    if (scrollPad) {
      // 废除隐藏态 bottomPill 的 50px 死占位与 clip-path 硬切：底留白严格收敛为 24px + 动态 dock 高度。
      scrollPad.style.setProperty("--dock-h", `${nextInset}px`);
      scrollPad.style.setProperty("--chat-composer-h", `${nextInset}px`);
      scrollPad.style.paddingBottom = `calc(24px + ${nextInset}px)`;
    }
    appliedScrollPadRef.current = scrollPad;

    if (viewport) {
      viewport.dispatchEvent(new Event(COMPOSER_INSET_SYNC_EVENT));
    }
    appliedViewportRef.current = viewport;

    if (
      appliedBottomPillRef.current &&
      appliedBottomPillRef.current !== bottomPill
    ) {
      appliedBottomPillRef.current.style.removeProperty("--dock-h");
      appliedBottomPillRef.current.style.removeProperty("--chat-composer-h");
      appliedBottomPillRef.current.style.removeProperty("inset-inline-start");
    }
    if (bottomPill) {
      bottomPill.style.setProperty("--dock-h", `${nextInset}px`);
      bottomPill.style.setProperty("--chat-composer-h", `${nextInset}px`);
      if (nextCenterX !== null) {
        bottomPill.style.insetInlineStart = `${nextCenterX}px`;
      } else {
        bottomPill.style.removeProperty("inset-inline-start");
      }
    }
    appliedBottomPillRef.current = bottomPill;
  }, [syncHandlesToVisibleFrame]);

  useExternalConnection(true, () => {
    const box = boxRef.current;
    const pane = paneOf(box);
    if (!box || !pane) return;

    let rafId: number | null = null;
    const observed = new Set<Element>();

    const syncDomPill = () => {
      const nextDomPill = Boolean(
        box.querySelector('[data-shape="pill"], .glass-composer-pill'),
      );
      setDomPill((prev) => (prev === nextDomPill ? prev : nextDomPill));
    };

    const observeContent = (ro: ResizeObserver | null) => {
      if (!ro) return;
      const targets = new Set<Element>([box, pane]);
      const viewport =
        appliedViewportRef.current?.isConnected &&
        appliedViewportRef.current.getAttribute("data-slot") ===
          "message-scroller-viewport" &&
        pane.contains(appliedViewportRef.current)
          ? appliedViewportRef.current
          : pane.querySelector('[data-slot="message-scroller-viewport"]');
      if (viewport) targets.add(viewport);
      for (const child of Array.from(box.children)) {
        if (
          (child as HTMLElement).dataset.dockHandles !== undefined ||
          (child as HTMLElement).dataset.dockLayoutTrigger !== undefined
        ) {
          continue;
        }
        targets.add(child);
        if (
          child.classList.contains("composer-frame") ||
          child.classList.contains("parallel-task-strip")
        ) {
          for (const inner of Array.from(child.children)) targets.add(inner);
        }
      }
      for (const el of observed) {
        if (!targets.has(el)) {
          ro.unobserve(el);
          observed.delete(el);
        }
      }
      for (const el of targets) {
        if (!observed.has(el)) {
          ro.observe(el);
          observed.add(el);
        }
      }
    };

    let ro: ResizeObserver | null = null;
    const isKeptHidden = () =>
      pane.closest<HTMLElement>('[data-testid="kept-page"]')?.dataset
        .visible === "false";

    const syncDockedRect = () => {
      const p = pane.getBoundingClientRect();
      if (p.width <= 0 || p.height <= 0) return;
      const frame = visibleFrameOf(box);
      const contentH =
        Math.ceil(frame.getBoundingClientRect().height) || DOCK_MIN_H;
      const next = resolveDockRect(
        readDockPrefs(),
        { w: p.width, h: p.height },
        contentH,
      );
      const prev = rectRef.current;
      const changed =
        (next === null) !== (prev === null) ||
        (next !== null &&
          prev !== null &&
          (next.x !== prev.x ||
            next.b !== prev.b ||
            next.w !== prev.w ||
            next.h !== prev.h));
      if (changed) {
        rectRef.current = next;
        applyDockStyle(box, next, pillRef.current, p.width);
        setRect(next);
      }
    };

    const runSync = () => {
      if (isKeptHidden()) return;
      syncDomPill();
      observeContent(ro);
      if (!drag.current) {
        if (dockDisabledRef.current) {
          if (box.dataset.docked === "true") {
            applyDockStyle(box, null, pillRef.current);
          }
        } else {
          syncDockedRect();
        }
      }
      syncInset();
    };

    const scheduleSync = () => {
      if (rafId !== null) return;
      if (typeof requestAnimationFrame !== "function") {
        runSync();
        return;
      }
      rafId = requestAnimationFrame(() => {
        rafId = null;
        runSync();
      });
    };
    scheduleSyncRef.current = scheduleSync;

    ro =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(() => {
            if (isKeptHidden()) return;
            scheduleSync();
          });

    // 仅观察 box 直接子节点（如 ParallelTaskStrip / 提示卡挂载与卸载），不观察整棵消息 pane，
    // 避免流式输出或批量消息插入触发全子树 MutationObserver 与多余 syncInset。
    const mo =
      typeof MutationObserver === "undefined"
        ? null
        : new MutationObserver(() => {
            if (isKeptHidden()) return;
            scheduleSync();
          });
    mo?.observe(box, { childList: true, subtree: false });

    const onBoxClick = () => scheduleSync();
    box.addEventListener("click", onBoxClick);

    const onInsetRequest = () => {
      if (isKeptHidden()) return;
      runSync();
    };
    pane.addEventListener(COMPOSER_INSET_REQUEST_EVENT, onInsetRequest);

    const offVisibility = keptVisibility.subscribe(() => {
      if (!keptVisibility.get() || isKeptHidden()) return;
      if (
        lastInsetRef.current === null ||
        !appliedScrollPadRef.current?.isConnected ||
        !appliedScrollPadRef.current.classList.contains("chat-scroll-pad") ||
        !appliedViewportRef.current?.isConnected ||
        appliedViewportRef.current.getAttribute("data-slot") !==
          "message-scroller-viewport"
      ) {
        runSync();
        return;
      }
      scheduleSync();
    });

    runSync();

    return () => {
      scheduleSyncRef.current = () => {};
      if (rafId !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(rafId);
      }
      offVisibility();
      pane.removeEventListener(COMPOSER_INSET_REQUEST_EVENT, onInsetRequest);
      box.removeEventListener("click", onBoxClick);
      mo?.disconnect();
      ro?.disconnect();
      observed.clear();
      lastInsetRef.current = null;
      lastScrollbarLeftWRef.current = null;
      lastScrollbarRightWRef.current = null;
      lastBottomPillCenterXRef.current = null;
      box.style.removeProperty("--dock-h");
      box.style.removeProperty("--chat-composer-h");
      box.style.removeProperty("--chat-scrollbar-left-w");
      box.style.removeProperty("--chat-scrollbar-right-w");
      syncDockedBottomScrim(box, null, 0);
      appliedScrollPadRef.current?.style.removeProperty("padding-bottom");
      appliedScrollPadRef.current?.style.removeProperty("--dock-h");
      appliedScrollPadRef.current?.style.removeProperty("--chat-composer-h");
      appliedScrollPadRef.current = null;
      appliedViewportRef.current = null;
      appliedBottomPillRef.current?.style.removeProperty("--dock-h");
      appliedBottomPillRef.current?.style.removeProperty("--chat-composer-h");
      appliedBottomPillRef.current?.style.removeProperty("inset-inline-start");
      appliedBottomPillRef.current = null;
      pane.style.removeProperty("--chat-composer-h");
    };
  });

  const onHandleDown = useCallback(
    (dir: DockDir) => (event: PointerEvent<HTMLSpanElement>) => {
      if (event.button !== 0) return;
      const box = boxRef.current;
      const pane = paneOf(box);
      if (!box || !pane) return;
      event.preventDefault();
      try {
        event.currentTarget.setPointerCapture(event.pointerId);
      } catch {
        // 合成事件测试环境或部分触控设备未注册活动指针，跳过捕获。
      }
      const paneRect = pane.getBoundingClientRect();
      const frameRect = visibleFrameOf(box).getBoundingClientRect();
      const current = rectRef.current;
      const vertical = dir.includes("n") || dir.includes("s");
      const { start, contentH } = measureVisibleDockStartRect(
        frameRect,
        paneRect,
        pill,
        vertical,
        current,
      );
      drag.current = {
        dir,
        px: event.clientX,
        py: event.clientY,
        contentH,
        paneW: paneRect.width,
        paneH: paneRect.height,
        start,
        current: start,
        moved: false,
      };
    },
    [pill],
  );

  const onHandleMove = useCallback((event: PointerEvent<HTMLSpanElement>) => {
    const d = drag.current;
    const box = boxRef.current;
    if (!d || !box) return;
    const next = applyDockDrag(
      d.start,
      d.dir,
      event.clientX - d.px,
      event.clientY - d.py,
      { w: d.paneW, h: d.paneH },
      d.contentH,
    );
    d.current = next;
    d.moved = true;
    applyDockStyle(box, next, pillRef.current, d.paneW);
    scheduleSyncRef.current();
  }, []);

  const onHandleEnd = useCallback(
    (event: PointerEvent<HTMLSpanElement>) => {
      const d = drag.current;
      if (!d) return;
      drag.current = null;
      try {
        event.currentTarget.releasePointerCapture(event.pointerId);
      } catch {
        /* 浏览器已释放 */
      }
      if (d.moved) {
        const mode = dockModeForPane(d.paneW);
        const nextEntry = dockRectToEntry(d.current, d.paneW);
        saveDockModePref(mode, nextEntry);
        rectRef.current = d.current;
        setRect(d.current);
        scheduleSyncRef.current();
      }
    },
    [],
  );

  const resetDock = useCallback(() => {
    const box = boxRef.current;
    const pane = paneOf(box);
    const paneW = pane?.getBoundingClientRect().width ?? 0;
    const mode = paneW > 0 ? dockModeForPane(paneW) : null;
    resetDockModePref(mode);
    rectRef.current = null;
    setRect(null);
    if (box) applyDockStyle(box, null, pillRef.current, paneW);
    scheduleSyncRef.current();
    announceSpatialStatus("输入框已恢复默认尺寸与位置");
  }, []);

  const measureDockContext = useCallback(
    (vertical: boolean) => {
      const box = boxRef.current;
      const pane = paneOf(box);
      if (!box || !pane) return null;
      const paneRect = pane.getBoundingClientRect();
      const frameRect = visibleFrameOf(box).getBoundingClientRect();
      if (paneRect.width <= 0 || paneRect.height <= 0) return null;
      const { start, contentH } = measureVisibleDockStartRect(
        frameRect,
        paneRect,
        pillRef.current,
        vertical,
        rectRef.current,
      );
      return {
        box,
        paneW: paneRect.width,
        paneH: paneRect.height,
        start,
        contentH,
      };
    },
    [],
  );

  const commitDockRect = useCallback(
    (
      box: HTMLDivElement,
      next: DockRect,
      paneW: number,
      announcement?: string,
    ) => {
      const mode = dockModeForPane(paneW);
      const nextEntry = dockRectToEntry(next, paneW);
      saveDockModePref(mode, nextEntry);
      rectRef.current = next;
      setRect(next);
      applyDockStyle(box, next, pillRef.current, paneW);
      scheduleSyncRef.current();
      if (announcement) announceSpatialStatus(announcement);
    },
    [],
  );

  const applyDockPreset = useCallback(
    (preset: "default" | "wide" | "tall") => {
      if (preset === "default") {
        resetDock();
        return;
      }
      const ctx = measureDockContext(preset === "tall");
      if (!ctx) return;
      const pane = { w: ctx.paneW, h: ctx.paneH };
      if (preset === "wide") {
        const targetW = Math.round(
          Math.min(ctx.paneW - 32, Math.max(DOCK_MIN_W, ctx.paneW * 0.84)),
        );
        const next = clampDockRect(
          {
            x: Math.round((ctx.paneW - targetW) / 2),
            b: ctx.start.b,
            w: targetW,
            h: ctx.start.h,
          },
          pane,
          ctx.contentH,
        );
        commitDockRect(ctx.box, next, ctx.paneW, "已切换为宽幅输入框");
        return;
      }
      const targetH = Math.round(
        Math.min(
          Math.max(240, ctx.paneH * 0.38),
          Math.max(DOCK_MIN_H, ctx.paneH - DOCK_MIN_B - 48),
        ),
      );
      const next = clampDockRect(
        {
          x: ctx.start.x,
          b: ctx.start.b,
          w: ctx.start.w,
          h: targetH,
        },
        pane,
        ctx.contentH,
      );
      commitDockRect(ctx.box, next, ctx.paneW, "已切换为高框输入框");
    },
    [commitDockRect, measureDockContext, resetDock],
  );

  const stepDockWidth = useCallback(
    (deltaW: number) => {
      const ctx = measureDockContext(false);
      if (!ctx) return;
      const pane = { w: ctx.paneW, h: ctx.paneH };
      const dragged = applyDockDrag(
        ctx.start,
        "e",
        deltaW,
        0,
        pane,
        ctx.contentH,
      );
      const centerX = ctx.start.x + ctx.start.w / 2;
      const centered = clampDockRect(
        {
          ...dragged,
          x: Math.round(centerX - dragged.w / 2),
        },
        pane,
        ctx.contentH,
      );
      if (Math.abs(centered.w - ctx.start.w) < 1) {
        announceSpatialStatus(
          deltaW > 0 ? "输入框已达到最大宽度" : "输入框已达到最小宽度",
        );
        return;
      }
      commitDockRect(
        ctx.box,
        centered,
        ctx.paneW,
        `输入框宽度 ${Math.round(centered.w)} 像素`,
      );
    },
    [commitDockRect, measureDockContext],
  );

  const stepDockHeight = useCallback(
    (deltaH: number) => {
      const ctx = measureDockContext(true);
      if (!ctx) return;
      const pane = { w: ctx.paneW, h: ctx.paneH };
      const next = applyDockDrag(
        ctx.start,
        "n",
        0,
        -deltaH,
        pane,
        ctx.contentH,
      );
      if (next.h === null || Math.abs(next.h - (ctx.start.h ?? 0)) < 1) {
        announceSpatialStatus(
          deltaH > 0 ? "输入框已达到最大高度" : "输入框已达到最小高度",
        );
        return;
      }
      commitDockRect(
        ctx.box,
        next,
        ctx.paneW,
        `输入框高度 ${Math.round(next.h)} 像素`,
      );
    },
    [commitDockRect, measureDockContext],
  );

  const stepDockBottom = useCallback(
    (deltaB: number) => {
      const ctx = measureDockContext(false);
      if (!ctx) return;
      const pane = { w: ctx.paneW, h: ctx.paneH };
      const next =
        ctx.start.h === null
          ? applyDockDrag(ctx.start, "s", 0, -deltaB, pane, ctx.contentH)
          : clampDockRect(
              { ...ctx.start, b: ctx.start.b + deltaB },
              pane,
              ctx.contentH,
            );
      if (Math.abs(next.b - ctx.start.b) < 1) {
        announceSpatialStatus(
          deltaB > 0 ? "输入框已到达顶部边界" : "输入框已贴近底部安全边界",
        );
        return;
      }
      commitDockRect(
        ctx.box,
        next,
        ctx.paneW,
        `输入框距底部 ${Math.round(next.b)} 像素`,
      );
    },
    [commitDockRect, measureDockContext],
  );

  const docked = rect !== null && !dockDisabled;
  const effectiveH = pill ? null : (rect?.h ?? null);
  const sized = docked && effectiveH !== null;
  const bottomScrim = docked && rect.b <= DOCK_BOTTOM_SCRIM_MAX_B;

  return (
    <ComposerDockShapeContext value={shapeContextValue}>
      <div
        className="chat-composer-box"
        data-bottom-scrim={bottomScrim ? "true" : undefined}
        data-docked={docked || undefined}
        data-floating="true"
        data-shape={effectiveShape}
        data-sized={sized || undefined}
        ref={setRefs}
        style={
          docked
            ? {
                left: rect.x,
                bottom: rect.b,
                width: rect.w,
                height: effectiveH ?? "auto",
                right: "auto",
                top: "auto",
                margin: 0,
                maxWidth: "none",
                padding: 0,
              }
            : !dockDisabled
              ? ({
                  "--chat-gutter": `${DOCK_TRIGGER_GUTTER}px`,
                } as CSSProperties)
              : undefined
        }
      >
        {children}
        {dockDisabled ? null : (
          <div
            className="pointer-events-auto absolute -top-9 right-4 z-10"
            data-dock-layout-trigger=""
            ref={triggerWrapRef}
          >
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button
                    aria-label="输入框尺寸与位置菜单"
                    data-testid="composer-dock-layout-trigger"
                    size="icon-sm"
                    title="调整输入框尺寸与位置"
                    type="button"
                    variant="ghost"
                  />
                }
              >
                <IconArrowsMaximize aria-hidden="true" className="size-3.5" />
              </DropdownMenuTrigger>
              <DropdownMenuContent
                align="end"
                className="w-60 p-1.5"
                side="top"
                sideOffset={6}
              >
                <DropdownMenuGroup>
                  <DropdownMenuLabel>{"尺寸预设"}</DropdownMenuLabel>
                  <DropdownMenuItem
                    data-testid="composer-dock-preset-default"
                    onClick={() => applyDockPreset("default")}
                  >
                    {"默认"}
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    data-testid="composer-dock-preset-wide"
                    onClick={() => applyDockPreset("wide")}
                  >
                    {"宽幅"}
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    data-testid="composer-dock-preset-tall"
                    onClick={() => applyDockPreset("tall")}
                  >
                    {"高框"}
                  </DropdownMenuItem>
                </DropdownMenuGroup>
                <DropdownMenuSeparator />
                <fieldset
                  aria-label="单步微调输入框尺寸与位置"
                  className="m-0 flex flex-col gap-1.5 border-0 px-1.5 py-1"
                >
                  <SpatialStepper
                    decreaseLabel="减小输入框宽度"
                    decreaseTestId="composer-dock-width-dec"
                    increaseLabel="增加输入框宽度"
                    increaseTestId="composer-dock-width-inc"
                    label="宽度"
                    onDecrease={() => stepDockWidth(-48)}
                    onIncrease={() => stepDockWidth(48)}
                    valueText={rect ? `${Math.round(rect.w)}px` : undefined}
                  />
                  <SpatialStepper
                    decreaseLabel="减小输入框高度"
                    decreaseTestId="composer-dock-height-dec"
                    disableDecrease={pill}
                    disableIncrease={pill}
                    increaseLabel="增加输入框高度"
                    increaseTestId="composer-dock-height-inc"
                    label="高度"
                    onDecrease={() => stepDockHeight(-36)}
                    onIncrease={() => stepDockHeight(36)}
                    valueText={
                      effectiveH !== null
                        ? `${Math.round(effectiveH)}px`
                        : undefined
                    }
                  />
                  <SpatialStepper
                    decreaseLabel="下移输入框位置"
                    decreaseTestId="composer-dock-bottom-dec"
                    increaseLabel="上移输入框位置"
                    increaseTestId="composer-dock-bottom-inc"
                    label="垂直位置"
                    onDecrease={() => stepDockBottom(-32)}
                    onIncrease={() => stepDockBottom(32)}
                    valueText={rect ? `${Math.round(rect.b)}px` : undefined}
                  />
                </fieldset>
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  data-testid="composer-dock-reset"
                  onClick={resetDock}
                >
                  <IconRefresh aria-hidden="true" className="size-3.5" />
                  {"重置默认"}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        )}
        {dockDisabled ? null : (
          <div
            aria-hidden="true"
            className="chat-dock-handles"
            data-dock-handles=""
            ref={handlesRef}
          >
            {DIRS.map((dir) => (
              // biome-ignore lint/a11y/noStaticElementInteractions: 纯指针的悬浮调整把手——不是键盘可达控件，整个把手层已对读屏隐藏
              <span
                className={`chat-dock-handle chat-dock-${dir}`}
                key={dir}
                onDoubleClick={resetDock}
                onPointerCancel={onHandleEnd}
                onPointerDown={onHandleDown(dir)}
                onPointerMove={onHandleMove}
                onPointerUp={onHandleEnd}
                title="拖动调整输入框大小，双击还原"
              />
            ))}
          </div>
        )}
      </div>
    </ComposerDockShapeContext>
  );
}

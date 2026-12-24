import {
  createContext,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
  type Ref,
  type RefObject,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { measureViewportScrollbarGutters } from "@/components/ui/message-scroller";
import { announceSpatialStatus } from "@/components/ui/spatial-controls";
import { useExternalConnection } from "@/hooks";
import { t, useT } from "@/lib/i18n";
import { useKeptVisibility } from "@/lib/kept-visible";
import { useCoarsePointer } from "@/lib/use-coarse-pointer";
import {
  applyDockDrag,
  COMPOSER_INSET_REQUEST_EVENT,
  COMPOSER_INSET_SYNC_EVENT,
  type ComposerShape,
  computeHandlesOverlayBounds,
  DOCK_BOTTOM_SCRIM_MAX_B,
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

// 滚动条可能只占一侧，输入框与消息列共用剩余空间的中线。
function chatColumn(box: HTMLElement, paneWidth: number) {
  const style = getComputedStyle(box);
  const gutter =
    Number.parseFloat(style.getPropertyValue("--chat-gutter")) || 16;
  const left =
    Number.parseFloat(style.getPropertyValue("--chat-scrollbar-left-w")) || 0;
  const right =
    Number.parseFloat(style.getPropertyValue("--chat-scrollbar-right-w")) || 0;
  return {
    center: (paneWidth + left - right) / 2,
    maxWidth: Math.max(0, paneWidth - left - right - 2 * gutter),
  };
}

function alignColumn(rect: DockRect, column: ReturnType<typeof chatColumn>) {
  const w = Math.min(column.maxWidth, Math.max(DOCK_MIN_W, rect.w));
  return { ...rect, w, x: column.center - w / 2 };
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
  centered = false,
  dockRef,
  shape: shapeProp,
  children,
}: {
  centered?: boolean;
  dockRef?: Ref<HTMLDivElement>;
  /** 显式传入输入栏形态；缺省时自动接收子级 ComposerShell 上报或回退读取 DOM。 */
  shape?: ComposerShape;
  children: ReactNode;
}) {
  useT();
  const boxRef = useRef<HTMLDivElement | null>(null);
  const handlesRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    window.dispatchEvent(new Event("chisabot-composer-change"));
    return () => {
      window.dispatchEvent(new Event("chisabot-composer-change"));
    };
  }, []);
  const [rect, setRect] = useState<DockRect | null>(null);
  const rectRef = useRef(rect);
  rectRef.current = rect;
  const [reportedShape, setReportedShape] = useState<ComposerShape | null>(
    null,
  );
  const [domPill, setDomPill] = useState(false);

  const effectiveShape: ComposerShape =
    shapeProp ?? reportedShape ?? (domPill ? "pill" : "card");
  const pill = effectiveShape === "pill";
  const pillRef = useRef(pill);
  pillRef.current = pill;

  const coarse = useCoarsePointer();
  const narrowViewport = useNarrowDockViewport();
  const keptVisibility = useKeptVisibility();
  const dockDisabled = centered || coarse || narrowViewport;
  const dockDisabledRef = useRef(dockDisabled);
  dockDisabledRef.current = dockDisabled;
  const lastInsetRef = useRef<number | null>(null);
  const lastScrollbarLeftWRef = useRef<number | null>(null);
  const lastScrollbarRightWRef = useRef<number | null>(null);
  const lastBottomPillCenterXRef = useRef<number | null>(null);
  const appliedScrollPadRef = useRef<HTMLElement | null>(null);
  const appliedBottomPillRef = useRef<HTMLElement | null>(null);
  const appliedViewportRef = useRef<HTMLElement | null>(null);
  const scheduleSyncRef = useRef<(immediate?: boolean) => void>(() => {});
  const settleInsetRef = useRef<{
    schedule: (candidateInset: number) => void;
    cancel: () => void;
  }>({
    schedule: () => {},
    cancel: () => {},
  });
  const drag = useRef<{
    dir: DockDir;
    px: number;
    py: number;
    start: DockRect;
    current: DockRect;
    moved: boolean;
    contentH: number;
    column: ReturnType<typeof chatColumn>;
    paneW: number;
    paneH: number;
  } | null>(null);

  const reportShape = useCallback((next: ComposerShape) => {
    setReportedShape((prev) => (prev === next ? prev : next));
    scheduleSyncRef.current();
  }, []);

  const shapeContextValue = useMemo(() => ({ reportShape }), [reportShape]);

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

  const syncHandlesToVisibleFrame = useCallback((box: HTMLDivElement) => {
    const handles = handlesRef.current;
    if (!handles) return;
    const frame = visibleFrameOf(box);
    const frameRect = frame.getBoundingClientRect();
    const boxRect = box.getBoundingClientRect();
    const bounds = computeHandlesOverlayBounds(frameRect, boxRect);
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
  }, []);

  const syncInset = useCallback(
    (options?: { immediate?: boolean; settledTarget?: number | null }) => {
      const immediate = options?.immediate === true;
      const settledTarget = options?.settledTarget ?? null;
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
      syncHandlesToVisibleFrame(box);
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
        const el = child as HTMLElement;
        if (
          el.dataset.dockHandles !== undefined ||
          el.dataset.dockKbdResizer !== undefined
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
      const composerWidth = Math.round(
        visibleFrameOf(box).getBoundingClientRect().width,
      );
      if (scrollPad && composerWidth > 0) {
        const contentWidth = `${composerWidth}px`;
        if (
          scrollPad.style.getPropertyValue("--chat-content-w") !== contentWidth
        ) {
          scrollPad.style.setProperty("--chat-content-w", contentWidth);
        }
      }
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
      const scrollPadChanged = appliedScrollPadRef.current !== scrollPad;
      const bottomPillChanged = appliedBottomPillRef.current !== bottomPill;
      const viewportChanged = appliedViewportRef.current !== viewport;
      const insetChanged = lastInsetRef.current !== nextInset;
      const guttersChanged =
        lastScrollbarLeftWRef.current !== scrollbarLeftW ||
        lastScrollbarRightWRef.current !== scrollbarRightW;
      const centerXChanged = lastBottomPillCenterXRef.current !== nextCenterX;
      if (
        !insetChanged &&
        !guttersChanged &&
        !centerXChanged &&
        !scrollPadChanged &&
        !bottomPillChanged &&
        !viewportChanged
      ) {
        settleInsetRef.current.cancel();
        if (!drag.current) {
          syncDockedBottomScrim(box, rectRef.current, paneRect.width);
        }
        return;
      }
      // Coalesce repeated height changes across consecutive animation frames so
      // .chat-scroll-pad paddingBottom writes once per settled height change.
      const canDeferInset =
        insetChanged &&
        !immediate &&
        !scrollPadChanged &&
        settledTarget !== nextInset &&
        typeof requestAnimationFrame === "function";
      if (canDeferInset) {
        settleInsetRef.current.schedule(nextInset);
        return;
      }
      settleInsetRef.current.cancel();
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
        appliedScrollPadRef.current.style.removeProperty("--chat-content-w");
      }
      if (scrollPad) {
        // 废除隐藏态 bottomPill 的 50px 死占位与 clip-path 硬切：底留白严格收敛为 24px + 动态 dock 高度。
        scrollPad.style.setProperty("--dock-h", `${nextInset}px`);
        scrollPad.style.setProperty("--chat-composer-h", `${nextInset}px`);
        scrollPad.style.paddingBottom = `calc(24px + ${nextInset}px)`;
      }
      appliedScrollPadRef.current = scrollPad;

      if (guttersChanged && box.dataset.docked) scheduleSyncRef.current();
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
    },
    [syncHandlesToVisibleFrame],
  );

  useExternalConnection(true, () => {
    const box = boxRef.current;
    const pane = paneOf(box);
    if (!box || !pane) return;

    let rafId: number | null = null;
    let rafImmediate = false;
    let settleRafId: number | null = null;
    let pendingInset: number | null = null;
    const observed = new Set<Element>();

    const cancelSettle = () => {
      if (settleRafId !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(settleRafId);
      }
      settleRafId = null;
      pendingInset = null;
    };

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
        const el = child as HTMLElement;
        if (
          el.dataset.dockHandles !== undefined ||
          el.dataset.dockKbdResizer !== undefined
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
      const saved = resolveDockRect(
        readDockPrefs(),
        { w: p.width, h: p.height },
        contentH,
      );
      const next = saved && alignColumn(saved, chatColumn(box, p.width));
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

    const runSync = (
      immediate = false,
      settledTarget: number | null = null,
    ) => {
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
      syncInset({ immediate, settledTarget });
    };

    const scheduleSettle = (candidateInset: number) => {
      if (pendingInset === candidateInset && settleRafId !== null) return;
      cancelSettle();
      pendingInset = candidateInset;
      let ranSync = false;
      const id = requestAnimationFrame(() => {
        ranSync = true;
        settleRafId = null;
        const settledTarget = pendingInset;
        pendingInset = null;
        if (isKeptHidden() || settledTarget === null) return;
        runSync(false, settledTarget);
      });
      if (!ranSync) settleRafId = id;
    };
    settleInsetRef.current = {
      schedule: scheduleSettle,
      cancel: cancelSettle,
    };

    const scheduleSync = (immediate = false) => {
      if (immediate) rafImmediate = true;
      if (rafId !== null) return;
      if (typeof requestAnimationFrame !== "function") {
        const nextImmediate = rafImmediate;
        rafImmediate = false;
        runSync(nextImmediate);
        return;
      }
      let ranSync = false;
      const id = requestAnimationFrame(() => {
        ranSync = true;
        rafId = null;
        const nextImmediate = rafImmediate;
        rafImmediate = false;
        runSync(nextImmediate);
      });
      if (!ranSync) rafId = id;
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
      runSync(true);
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
        runSync(true);
        return;
      }
      scheduleSync();
    });

    runSync(true);

    return () => {
      scheduleSyncRef.current = () => {};
      settleInsetRef.current = { schedule: () => {}, cancel: () => {} };
      cancelSettle();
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
      appliedScrollPadRef.current?.style.removeProperty("--chat-content-w");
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
        column: chatColumn(box, paneRect.width),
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
    const resized = applyDockDrag(
      d.start,
      d.dir,
      0,
      event.clientY - d.py,
      { w: d.paneW, h: d.paneH },
      d.contentH,
    );
    // 两边同步移动，拖动侧跟随指针。窄条调整宽度时保留宽条的高度。
    const dx = event.clientX - d.px;
    if (d.dir.includes("e")) resized.w += 2 * dx;
    if (d.dir.includes("w")) resized.w -= 2 * dx;
    if (pillRef.current) resized.h = rectRef.current?.h ?? null;
    const next = alignColumn(resized, d.column);
    d.current = next;
    d.moved = true;
    applyDockStyle(box, next, pillRef.current, d.paneW);
    scheduleSyncRef.current();
  }, []);

  const onHandleEnd = useCallback((event: PointerEvent<HTMLSpanElement>) => {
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
      scheduleSyncRef.current(true);
    }
  }, []);

  const resetDock = useCallback(() => {
    const box = boxRef.current;
    const pane = paneOf(box);
    const paneW = pane?.getBoundingClientRect().width ?? 0;
    const mode = paneW > 0 ? dockModeForPane(paneW) : null;
    resetDockModePref(mode);
    rectRef.current = null;
    setRect(null);
    if (box) applyDockStyle(box, null, pillRef.current, paneW);
    scheduleSyncRef.current(true);
    announceSpatialStatus(t("dock.restored"));
  }, []);

  const stepDockSize = useCallback((deltaW: number, deltaH: number) => {
    const box = boxRef.current;
    const pane = paneOf(box);
    if (!box || !pane) return;
    const paneRect = pane.getBoundingClientRect();
    if (paneRect.width <= 0 || paneRect.height <= 0) return;
    const frameRect = visibleFrameOf(box).getBoundingClientRect();
    const vertical = deltaH !== 0;
    const { start, contentH } = measureVisibleDockStartRect(
      frameRect,
      paneRect,
      pillRef.current,
      vertical,
      rectRef.current,
    );
    const column = chatColumn(box, paneRect.width);
    const resized = vertical
      ? applyDockDrag(
          start,
          "n",
          0,
          -deltaH,
          { w: paneRect.width, h: paneRect.height },
          contentH,
        )
      : { ...start, w: start.w + deltaW };
    if (pillRef.current) resized.h = rectRef.current?.h ?? null;
    const next = alignColumn(resized, column);
    if (vertical) {
      if (next.h === null || Math.abs(next.h - (start.h ?? 0)) < 1) {
        announceSpatialStatus(
          deltaH > 0 ? t("dock.maxHeight") : t("dock.minHeight"),
        );
        return;
      }
    } else if (Math.abs(next.w - start.w) < 1) {
      announceSpatialStatus(
        deltaW > 0 ? t("dock.maxWidth") : t("dock.minWidth"),
      );
      return;
    }
    const mode = dockModeForPane(paneRect.width);
    saveDockModePref(mode, dockRectToEntry(next, paneRect.width));
    rectRef.current = next;
    setRect(next);
    applyDockStyle(box, next, pillRef.current, paneRect.width);
    scheduleSyncRef.current(true);
    announceSpatialStatus(
      vertical
        ? t("dock.heightPx", { px: Math.round(next.h ?? contentH) })
        : t("dock.widthPx", { px: Math.round(next.w) }),
    );
  }, []);

  const onKeyboardResize = useCallback(
    (event: KeyboardEvent<HTMLButtonElement>) => {
      const stepW = event.shiftKey ? 96 : 48;
      const stepH = event.shiftKey ? 72 : 36;
      if (event.key === "ArrowRight") {
        event.preventDefault();
        stepDockSize(stepW, 0);
      } else if (event.key === "ArrowLeft") {
        event.preventDefault();
        stepDockSize(-stepW, 0);
      } else if (event.key === "ArrowUp" && !pillRef.current) {
        event.preventDefault();
        stepDockSize(0, stepH);
      } else if (event.key === "ArrowDown" && !pillRef.current) {
        event.preventDefault();
        stepDockSize(0, -stepH);
      } else if (event.key === "0" || event.key === "Home") {
        event.preventDefault();
        resetDock();
      }
    },
    [resetDock, stepDockSize],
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
        data-floating={!centered}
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
            : undefined
        }
      >
        {children}
        {dockDisabled ? null : (
          <button
            aria-label={t("dock.resizeAria")}
            className="chat-dock-kbd-resizer"
            data-dock-kbd-resizer=""
            data-testid="composer-dock-kbd-resizer"
            onClick={resetDock}
            onKeyDown={onKeyboardResize}
            type="button"
          >
            {t("dock.resizeLabel")}
          </button>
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
                data-testid={`composer-dock-handle-${dir}`}
                key={dir}
                onDoubleClick={resetDock}
                onPointerCancel={onHandleEnd}
                onPointerDown={onHandleDown(dir)}
                onPointerMove={onHandleMove}
                onPointerUp={onHandleEnd}
                title={t("dock.dragTitle")}
              />
            ))}
          </div>
        )}
      </div>
    </ComposerDockShapeContext>
  );
}

import {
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
} from "react";
import { measureViewportScrollbarGutters } from "@/components/ui/message-scroller";
import { useExternalConnection } from "@/hooks";
import { useCoarsePointer } from "@/lib/use-coarse-pointer";
import {
  applyDockDrag,
  type ComposerShape,
  computeHandlesOverlayBounds,
  DOCK_BOTTOM_SCRIM_MAX_B,
  DOCK_MIN_H,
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
  const coarseRef = useRef(coarse);
  coarseRef.current = coarse;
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
      return;
    }
    handles.style.left = `${bounds.left}px`;
    handles.style.top = `${bounds.top}px`;
    handles.style.width = `${bounds.width}px`;
    handles.style.height = `${bounds.height}px`;
    handles.style.right = "auto";
    handles.style.bottom = "auto";
  }, []);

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
    syncHandlesToVisibleFrame(box);
    const paneRect = pane.getBoundingClientRect();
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
      if ((child as HTMLElement).dataset.dockHandles !== undefined) continue;
      if (child.classList.contains("composer-frame")) {
        for (const inner of Array.from(child.children)) visit(inner);
      } else {
        visit(child);
      }
    }
    const nextInset = hasContentRect
      ? Math.max(0, Math.round(paneRect.bottom - top))
      : 0;
    const scrollPad = pane.querySelector<HTMLElement>(".chat-scroll-pad");
    const bottomPill = pane.querySelector<HTMLElement>(".chat-bottom-pill");
    const viewport = pane.querySelector<HTMLElement>(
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
      viewport.dispatchEvent(new Event("chisabot:composer-inset-sync"));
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
      const viewport = pane.querySelector(
        '[data-slot="message-scroller-viewport"]',
      );
      if (viewport) targets.add(viewport);
      for (const child of Array.from(box.children)) {
        if ((child as HTMLElement).dataset.dockHandles !== undefined) continue;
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
      if (!drag.current && !coarseRef.current) {
        syncDockedRect();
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
            syncInset();
            scheduleSync();
          });

    // 聊天列表从骨架屏切到正文或 ParallelTaskStrip 挂载/展开时同步补齐监听与高度。
    const mo =
      typeof MutationObserver === "undefined"
        ? null
        : new MutationObserver((records) => {
            if (isKeptHidden()) return;
            const touchedBox = records.some((record) =>
              box.contains(record.target),
            );
            const nextPad = pane.querySelector<HTMLElement>(".chat-scroll-pad");
            const nextPill =
              pane.querySelector<HTMLElement>(".chat-bottom-pill");
            const nextVp = pane.querySelector<HTMLElement>(
              '[data-slot="message-scroller-viewport"]',
            );
            if (
              touchedBox ||
              nextPad !== appliedScrollPadRef.current ||
              nextPill !== appliedBottomPillRef.current ||
              nextVp !== appliedViewportRef.current
            ) {
              scheduleSync();
            }
          });
    mo?.observe(pane, { childList: true, subtree: true });

    const onBoxClick = () => scheduleSync();
    box.addEventListener("click", onBoxClick);

    runSync();

    return () => {
      scheduleSyncRef.current = () => {};
      if (rafId !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(rafId);
      }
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
      event.currentTarget.setPointerCapture(event.pointerId);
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
  }, []);

  const docked = rect !== null && !coarse;
  const effectiveH = pill ? null : (rect?.h ?? null);
  const sized = docked && effectiveH !== null;
  const bottomScrim = docked && rect.b <= DOCK_BOTTOM_SCRIM_MAX_B;

  return (
    <ComposerDockShapeContext.Provider value={shapeContextValue}>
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
            : undefined
        }
      >
        {children}
        {coarse ? null : (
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
    </ComposerDockShapeContext.Provider>
  );
}

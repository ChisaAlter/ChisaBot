import {
  type PointerEvent,
  type ReactNode,
  type Ref,
  type RefObject,
  useCallback,
  useRef,
  useState,
} from "react";
import { useExternalConnection } from "@/hooks";
import { useSimpleMode } from "@/lib/simple-mode";
import { useCoarsePointer } from "@/lib/use-coarse-pointer";
import {
  applyDockDrag,
  DOCK_MIN_H,
  type DockDir,
  type DockRect,
  dockModeForPane,
  dockRectToEntry,
  resolveDockRect,
} from "./dock-geometry";
import {
  readDockPrefs,
  resetDockModePref,
  saveDockModePref,
} from "./dock-prefs";

const DIRS: readonly DockDir[] = ["n", "e", "s", "w", "ne", "nw", "se", "sw"];

function paneOf(box: HTMLElement | null): HTMLElement | null {
  return (
    (box?.offsetParent as HTMLElement | null) ?? box?.parentElement ?? null
  );
}

function applyDockStyle(
  box: HTMLDivElement,
  rect: DockRect | null,
  pill: boolean,
) {
  if (!rect) {
    delete box.dataset.docked;
    delete box.dataset.sized;
    box.style.left = "";
    box.style.bottom = "";
    box.style.width = "";
    box.style.height = "";
    box.style.right = "";
    box.style.top = "";
    box.style.margin = "";
    box.style.maxWidth = "";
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
}

/**
 * 悬浮输入框底座：box 脱离文档流、绝对定位压在对话底边上，把手可四边/角拖动
 * 调整宽高，尺寸记进 localStorage。内容占据的底部高度写进面板 CSS 变量
 * `--chat-composer-h`，滚动区拿它加底部内边距，保证最后一条消息能滚到卡片上方。
 */
export function ComposerDock({
  dockRef,
  children,
}: {
  dockRef?: Ref<HTMLDivElement>;
  children: ReactNode;
}) {
  const boxRef = useRef<HTMLDivElement | null>(null);
  const [rect, setRect] = useState<DockRect | null>(null);
  const rectRef = useRef(rect);
  rectRef.current = rect;
  // 收起横条没有「拉高」概念：DOM 里出现 .glass-composer-pill 时把 h 视为自然高。
  const [pill, setPill] = useState(false);
  const pillRef = useRef(pill);
  pillRef.current = pill;
  const coarse = useCoarsePointer();
  const coarseRef = useRef(coarse);
  coarseRef.current = coarse;
  const simpleMode = useSimpleMode();
  const simpleModeRef = useRef(simpleMode);
  simpleModeRef.current = simpleMode;
  const lastInsetRef = useRef<number | null>(null);
  const lastBottomPillClearanceRef = useRef<number | null>(null);
  const lastBottomPillCenterXRef = useRef<number | null>(null);
  const lastClipBottomRef = useRef<number | null>(null);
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
    // 内容顶边与底边 = box 内可见子节点上下极值（提示卡 / 附件条 / 表单谁高算谁），
    // 把手层不计入；composer-frame 本身会占满框，要取它里面的内容。
    let top = paneRect.bottom;
    let bottom = paneRect.top;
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
      bottom = Math.max(bottom, r.bottom);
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
    const nextInset = Math.max(0, Math.round(paneRect.bottom - top));
    const bottomGap = hasContentRect
      ? Math.max(0, Math.round(paneRect.bottom - bottom))
      : 0;
    const bottomDocked = box.dataset.docked !== "true" || bottomGap <= 48;
    // 贴底悬浮时裁切视口底缘（含卡片底部 6px 内收，盖住大圆角下缘），彻底杜绝底层消息从输入栏下方透出；
    // 拖到屏幕中段悬浮时不裁切下方开阔对话区。clip-path 非继承，仅标脏 1 节点（零子树重排）。
    const nextClipBottom =
      nextInset > 0 && bottomDocked && bottomGap > 0
        ? Math.min(Math.max(0, nextInset - 12), bottomGap + 6)
        : 0;
    const scrollPad = pane.querySelector<HTMLElement>(".chat-scroll-pad");
    const bottomPill = pane.querySelector<HTMLElement>(".chat-bottom-pill");
    const viewport = pane.querySelector<HTMLElement>(
      '[data-slot="message-scroller-viewport"]',
    );
    /*
     * 「回到底部」只在离底后出现，但它出现的那一刻不能盖住末尾正文：底部留白预留它自身
     * 距输入栏的 16px 间距 + 整条命中高度。`--chat-composer-h` 仍只记输入框占用，不能叠算两次。
     */
    const bottomPillClearance = bottomPill
      ? Math.ceil(bottomPill.offsetHeight)
      : 0;
    const pillGap = bottomPillClearance > 0 ? 16 : 0;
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
      lastBottomPillClearanceRef.current === bottomPillClearance &&
      lastBottomPillCenterXRef.current === nextCenterX &&
      lastClipBottomRef.current === nextClipBottom &&
      appliedScrollPadRef.current === scrollPad &&
      appliedBottomPillRef.current === bottomPill &&
      appliedViewportRef.current === viewport
    ) {
      return;
    }
    lastInsetRef.current = nextInset;
    lastBottomPillClearanceRef.current = bottomPillClearance;
    lastBottomPillCenterXRef.current = nextCenterX;
    lastClipBottomRef.current = nextClipBottom;
    // 不在包裹 4,500+ 消息节点的 pane 上写继承型 --chat-composer-h（单次触发 ~200ms 全树 RecalcStyle）；
    // 直接给 .chat-scroll-pad 写非继承 padding-bottom、给视口写非继承 clip-path，给叶子按钮 .chat-bottom-pill 写 --chat-composer-h。
    if (
      appliedScrollPadRef.current &&
      appliedScrollPadRef.current !== scrollPad
    ) {
      appliedScrollPadRef.current.style.removeProperty("padding-bottom");
    }
    if (scrollPad) {
      scrollPad.style.paddingBottom = `calc(24px + ${nextInset + bottomPillClearance + pillGap}px)`;
    }
    appliedScrollPadRef.current = scrollPad;
    if (appliedViewportRef.current && appliedViewportRef.current !== viewport) {
      appliedViewportRef.current.style.removeProperty("clip-path");
    }
    if (viewport) {
      if (nextClipBottom > 0) {
        viewport.style.clipPath = `inset(0px 0px ${nextClipBottom}px 0px)`;
      } else {
        viewport.style.removeProperty("clip-path");
      }
      viewport.dispatchEvent(new Event("chisabot:composer-inset-sync"));
    }
    appliedViewportRef.current = viewport;
    if (
      appliedBottomPillRef.current &&
      appliedBottomPillRef.current !== bottomPill
    ) {
      appliedBottomPillRef.current.style.removeProperty("--chat-composer-h");
      appliedBottomPillRef.current.style.removeProperty("inset-inline-start");
    }
    if (bottomPill) {
      bottomPill.style.setProperty("--chat-composer-h", `${nextInset}px`);
      if (nextCenterX !== null) {
        bottomPill.style.insetInlineStart = `${nextCenterX}px`;
      } else {
        bottomPill.style.removeProperty("inset-inline-start");
      }
    }
    appliedBottomPillRef.current = bottomPill;
  }, []);

  useExternalConnection(true, () => {
    const box = boxRef.current;
    const pane = paneOf(box);
    if (!box || !pane) return;

    let rafId: number | null = null;
    const observed = new Set<Element>();

    const syncPill = () => {
      const nextPill = Boolean(box.querySelector(".glass-composer-pill"));
      pillRef.current = nextPill;
      setPill((prev) => (prev === nextPill ? prev : nextPill));
    };

    const observeContent = (ro: ResizeObserver | null) => {
      if (!ro) return;
      const targets = new Set<Element>([box, pane]);
      const pillEl = pane.querySelector(".chat-bottom-pill");
      if (pillEl) targets.add(pillEl);
      for (const child of Array.from(box.children)) {
        if ((child as HTMLElement).dataset.dockHandles !== undefined) continue;
        targets.add(child);
        if (child.classList.contains("composer-frame")) {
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
      const contentH =
        Math.ceil(box.getBoundingClientRect().height) || DOCK_MIN_H;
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
        applyDockStyle(box, next, pillRef.current);
        setRect(next);
      }
    };

    const runSync = (_clamp: boolean) => {
      if (isKeptHidden()) return;
      syncPill();
      observeContent(ro);
      if (!drag.current && !simpleModeRef.current && !coarseRef.current) {
        syncDockedRect();
      }
      syncInset();
    };

    let pendingClamp = false;
    const scheduleSync = (clamp = false) => {
      pendingClamp = pendingClamp || clamp;
      if (rafId !== null) return;
      if (typeof requestAnimationFrame !== "function") {
        const shouldClamp = pendingClamp;
        pendingClamp = false;
        runSync(shouldClamp);
        return;
      }
      rafId = requestAnimationFrame(() => {
        rafId = null;
        const shouldClamp = pendingClamp;
        pendingClamp = false;
        runSync(shouldClamp);
      });
    };
    scheduleSyncRef.current = () => scheduleSync(false);

    // 内容高变化（编辑、附件条、横条⇄卡片）→ 同步更新 padding-bottom（lastInsetRef 有脏检查），
    // 消除发送清空输入框后晚一帧 rAF 收缩导致的 clamp 弹跳；其余 pill/clamp 仍由 rAF 合并处理。
    ro =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(() => {
            if (isKeptHidden()) return;
            syncInset();
            scheduleSync(true);
          });

    // 聊天列表从骨架屏切到正文或切到虚拟列表时，.chat-scroll-pad / .chat-bottom-pill / viewport
    // 可能晚于 ComposerDock 挂载；O(1) 引用比对避免流式输出时重复排版。
    const mo =
      typeof MutationObserver === "undefined"
        ? null
        : new MutationObserver(() => {
            if (isKeptHidden()) return;
            const nextPad = pane.querySelector<HTMLElement>(".chat-scroll-pad");
            const nextPill =
              pane.querySelector<HTMLElement>(".chat-bottom-pill");
            const nextVp = pane.querySelector<HTMLElement>(
              '[data-slot="message-scroller-viewport"]',
            );
            if (
              nextPad !== appliedScrollPadRef.current ||
              nextPill !== appliedBottomPillRef.current ||
              nextVp !== appliedViewportRef.current ||
              (Boolean(nextPill) && lastBottomPillClearanceRef.current === 0)
            ) {
              scheduleSync(false);
            }
          });
    mo?.observe(pane, { childList: true, subtree: true });

    // 定高模式下点击「收起/展开」会替换内部 form，但 box 外高可能不变；冒泡 click 兜底一帧同步。
    const onBoxClick = () => scheduleSync(false);
    box.addEventListener("click", onBoxClick);

    runSync(false);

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
      lastBottomPillClearanceRef.current = null;
      lastBottomPillCenterXRef.current = null;
      lastClipBottomRef.current = null;
      appliedScrollPadRef.current?.style.removeProperty("padding-bottom");
      appliedScrollPadRef.current = null;
      appliedViewportRef.current?.style.removeProperty("clip-path");
      appliedViewportRef.current = null;
      appliedBottomPillRef.current?.style.removeProperty("--chat-composer-h");
      appliedBottomPillRef.current?.style.removeProperty("inset-inline-start");
      appliedBottomPillRef.current = null;
      pane.style.removeProperty("--chat-composer-h");
    };
  });

  // 精简模式切入时中止残留拖拽、清除直接写进 DOM 的 inline 定位并重算底部留白；保留 localStorage，切回标准模式无缝还原。
  useExternalConnection(simpleMode ? "simple" : "standard", () => {
    const box = boxRef.current;
    const pane = paneOf(box);
    if (simpleMode) {
      drag.current = null;
      rectRef.current = null;
      setRect(null);
      if (box) applyDockStyle(box, null, pillRef.current);
    } else if (box && pane && !coarse) {
      const p = pane.getBoundingClientRect();
      const contentH =
        Math.ceil(box.getBoundingClientRect().height) || DOCK_MIN_H;
      const next =
        p.width > 0 && p.height > 0
          ? resolveDockRect(readDockPrefs(), { w: p.width, h: p.height }, contentH)
          : null;
      rectRef.current = next;
      setRect(next);
      applyDockStyle(box, next, pillRef.current);
    }
    scheduleSyncRef.current();
  });

  const onHandleDown = useCallback(
    (dir: DockDir) => (event: PointerEvent<HTMLSpanElement>) => {
      if (event.button !== 0 || simpleModeRef.current) return;
      const box = boxRef.current;
      const pane = paneOf(box);
      if (!box || !pane) return;
      event.preventDefault();
      event.currentTarget.setPointerCapture(event.pointerId);
      const paneRect = pane.getBoundingClientRect();
      const boxRect = box.getBoundingClientRect();
      const current = rectRef.current;
      const effH = pill ? null : (current?.h ?? null);
      const vertical = dir.includes("n") || dir.includes("s");
      const start: DockRect = {
        x: current?.x ?? boxRect.left - paneRect.left,
        b: current?.b ?? paneRect.bottom - boxRect.bottom,
        w: current?.w ?? boxRect.width,
        // 横条永远自然高；展开卡片第一次竖向拖时把当前高固化为起点。
        h: pill ? null : (effH ?? (vertical ? boxRect.height : null)),
      };
      drag.current = {
        dir,
        px: event.clientX,
        py: event.clientY,
        contentH: boxRect.height,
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
    applyDockStyle(box, next, pillRef.current);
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
    if (box) applyDockStyle(box, null, pillRef.current);
    scheduleSyncRef.current();
  }, []);

  const docked = rect !== null && !coarse && !simpleMode;
  const effectiveH = pill ? null : (rect?.h ?? null);
  const sized = docked && effectiveH !== null;

  return (
    <div
      className="chat-composer-box"
      data-docked={docked || undefined}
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
            }
          : undefined
      }
    >
      {children}
      {coarse || simpleMode ? null : (
        <div
          aria-hidden="true"
          className="chat-dock-handles"
          data-dock-handles=""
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
  );
}

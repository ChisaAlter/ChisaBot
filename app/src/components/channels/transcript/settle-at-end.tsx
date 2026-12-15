import { memo, useLayoutEffect, useRef, useState } from "react";
import {
  COMPOSER_INSET_REQUEST_EVENT,
  COMPOSER_INSET_SYNC_EVENT,
} from "@/components/channels/composer/dock-geometry";
import { useKeptSlot } from "@/components/layout/keep-alive";
import { useMessageScroller } from "@/components/ui/message-scroller";
import { useExternalConnection } from "@/hooks";
import { isMessageHeld } from "@/lib/channels/focus-message";
import { TAIL_ANCHOR_SLACK_EVENT } from "@/lib/chat/tail-first-paint";
import { setThreadUi, threadUi } from "@/lib/chat/ui-memory";
import { objectConnectionKey } from "@/lib/connection-key";

/** 最近一次新出现的用户消息是不是「连续聊天」里发的（§94）。 */
export type SendMode = { id: string | null; continuous: boolean };

/** 恢复完成后还钉在底部多久（毫秒）：晚到的「已停止」行、图片撑高、存储补进来的几轮都在这段时间里。 */
export const SETTLE_AFTER_HYDRATE_MS = 2500;

/** 外部触发跳转到历史消息时通知 SettleAtEnd 退出 pinned。 */
export const DETACH_PIN_EVENT = "chisabot:scroll-detach-pin";

/**
 * 对话滚动单一事实源（Single Source of Truth）：
 * - 仅维护单一 `pinned` 状态不变量：
 *   1. 仅由真实用户输入（wheel 向上 deltaY < 0、touchmove、ArrowUp/PageUp/Home/Shift+Space、pointerdown 拖滚动条、
 *      或外部 scrollToMessage 跳转）退出 `pinned`；绝不因内容增减或收缩 clamp 翻转。
 *   2. 仅由用户发送新消息、点击「回到底部」、或主动滚回底缘 `<= 4px` 重新进入 `pinned`。
 * - `pinned` 下在视口同步维护 `data-cb-pinned="true"`（带脏检查），由 CSS 关闭浏览器原生 `overflow-anchor` 防互搏；
 *   唯一 `ResizeObserver(content & viewport, { box: "border-box" })` 的 `pinNow` 在绘制前同步瞬时落底（`behavior: "instant"`）。
 * - 保留 `TAIL_ANCHOR_SLACK_EVENT` 对不足一屏历史补全（`tail-first-prepend-anchor`）的锚点垫高支持。
 */
export function SettleAtEndImpl({
  hydrating,
  opening = false,
  newestUserMessageId,
  viewport,
  scrollKey,
  slack,
  settleKey,
}: {
  /** 这一段对话正在回答。 */
  busy?: boolean;
  /** 刚出现的那条用户消息是不是连续聊天里发的（§94）。 */
  sendMode?: React.RefObject<SendMode>;
  hydrating: boolean;
  /** 还在「打开」这段对话的窗口里（`useOpeningWindow`）：历史补齐不是新的一轮。 */
  opening?: boolean;
  newestUserMessageId: string | null;
  viewport: React.RefObject<HTMLDivElement | null>;
  /** 滚动位置记在哪（DESIGN.md §88）；没有就只管钉在底部。 */
  scrollKey?: string;
  /** 最后一条下面的锚点垫高（仅用于 TAIL_ANCHOR_SLACK_EVENT）。 */
  slack: React.RefObject<HTMLDivElement | null>;
  /** 决定什么时候同步校准贴底的尾部署名（避免空依赖每次渲染强制重排）。 */
  settleKey?: string;
}) {
  const { scrollToMessage } = useMessageScroller();
  const [memo] = useState(() =>
    scrollKey ? (threadUi(scrollKey)?.scroll ?? null) : null,
  );
  const state = useRef({
    pinned: !(memo && !memo.atBottom && memo.anchor),
    restore: memo && !memo.atBottom && memo.anchor ? memo : null,
    hydrating,
    baseline: newestUserMessageId,
    wasHydrating: hydrating,
    slackPx: 0,
    anchorHold: false,
  });

  const setSlack = (px: number) => {
    const el = slack.current;
    const next = Math.max(0, Math.round(px));
    state.current.slackPx = next;
    state.current.anchorHold = false;
    if (!el) return;
    if (next === 0) {
      el.style.display = "none";
      el.style.height = "";
      el.style.marginTop = "";
      return;
    }
    const column = el.parentElement?.parentElement;
    const gap = column ? getComputedStyle(column).rowGap : "0px";
    el.style.display = "block";
    el.style.marginTop = gap && gap !== "normal" ? `calc(-1 * ${gap})` : "0px";
    el.style.height = `${next}px`;
  };

  const pinActionRef = useRef<(() => void) | null>(null);

  // biome-ignore lint/correctness/useExhaustiveDependencies: 滚动位置状态机：状态放在 ref 里，只在 hydrating / 最新用户消息 / opening 变化时同步
  useLayoutEffect(() => {
    const s = state.current;
    s.hydrating = hydrating;
    if (hydrating) {
      s.baseline = newestUserMessageId;
    } else if (s.wasHydrating) {
      s.baseline = newestUserMessageId;
      if (!s.restore && s.pinned) {
        pinActionRef.current?.();
      }
    } else if (newestUserMessageId !== s.baseline) {
      s.baseline = newestUserMessageId;
      if (!opening && newestUserMessageId !== null) {
        // 用户发送新消息：清除历史锚点垫高，进入 pinned 并同步瞬时落底。
        s.restore = null;
        s.anchorHold = false;
        if (s.slackPx > 0) setSlack(0);
        s.pinned = true;
        pinActionRef.current?.();
      }
    }
    s.wasHydrating = hydrating;
  }, [hydrating, newestUserMessageId, opening]);

  const lastSettleKey = useRef(settleKey);
  const scrollMaxCacheRef = useRef<number | null>(null);
  // 流式增量或行高变更提交后，在进入下一帧 rAF / 绘制前同步校齐底部，消除 1 帧滞后。
  useLayoutEffect(() => {
    scrollMaxCacheRef.current = null;
    if (lastSettleKey.current === settleKey) return;
    lastSettleKey.current = settleKey;
    const s = state.current;
    if (!s.hydrating && s.pinned && !s.restore && !s.anchorHold) {
      pinActionRef.current?.();
    }
  }, [settleKey]);

  // 离开对话：最后记一次位置。用 layout 的清理——那时 DOM 还在页面上，量得出来。
  const finalWrite = useRef<(() => void) | null>(null);
  useLayoutEffect(() => () => finalWrite.current?.(), []);

  const keptSlot = useKeptSlot();
  useExternalConnection(keptSlot ? `settle:${keptSlot.slotKey}` : false, () => {
    if (!keptSlot) return;
    type KeptScrollSnapshot =
      | { kind: "hydrating" }
      | { kind: "pinned"; settleKey: string }
      | { kind: "offset"; top: number; settleKey: string };
    let restoreRaf: number | null = null;
    const off = keptSlot.registerScroll({
      save: (): KeptScrollSnapshot => {
        const element = viewport.current;
        const s = state.current;
        if (!element?.isConnected || s.hydrating) return { kind: "hydrating" };
        if (s.pinned) {
          return { kind: "pinned", settleKey: lastSettleKey.current ?? "" };
        }
        return {
          kind: "offset",
          top: element.scrollTop,
          settleKey: lastSettleKey.current ?? "",
        };
      },
      restore: (saved) => {
        const element = viewport.current;
        if (!element?.isConnected) return;
        const s = state.current;
        const data = saved as KeptScrollSnapshot | null | undefined;
        // hydrating 期间切走时历史锚点尚未落位，必须完整保留 s.restore 与 s.pinned，绝不覆盖为贴底。
        if (!data || data.kind === "hydrating") {
          if (!s.hydrating && s.restore) {
            pinActionRef.current?.();
          }
          return;
        }
        if (data.kind === "pinned") {
          s.pinned = true;
          s.restore = null;
          if (data.settleKey === (lastSettleKey.current ?? "")) {
            // 隐藏期间无新消息到达：保活容器原本已贴底，跳过 useLayoutEffect 同步 pinNow 强排，
            // 交由单次 rAF 轻校验，兼顾切换零回流与流式追底契约。
            if (
              restoreRaf !== null &&
              typeof cancelAnimationFrame === "function"
            ) {
              cancelAnimationFrame(restoreRaf);
            }
            if (typeof requestAnimationFrame === "function") {
              restoreRaf = requestAnimationFrame(() => {
                restoreRaf = null;
                pinActionRef.current?.();
              });
            }
            return;
          }
          pinActionRef.current?.();
          return;
        }
        s.pinned = false;
        delete element.dataset.cbPinned;
        if (Math.abs(element.scrollTop - data.top) >= 1) {
          if (typeof element.scrollTo === "function") {
            element.scrollTo({ top: data.top, behavior: "instant" });
          } else {
            element.scrollTop = data.top;
          }
        }
      },
    });
    return () => {
      if (restoreRaf !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(restoreRaf);
        restoreRaf = null;
      }
      off();
    };
  });

  useExternalConnection(
    `${scrollKey ?? ""}\0${objectConnectionKey(scrollToMessage)}\0${objectConnectionKey(viewport)}`,
    () => {
      const element = viewport.current;
      const content = element?.querySelector<HTMLElement>(
        '[data-slot="message-scroller-content"]',
      );
      if (!element || !content) return;
      const s = state.current;
      const held = () => isMessageHeld(element);
      // 聊天被 KeepAliveStage 藏起（content-visibility: hidden, data-visible="false"）时绝不读
      // scrollHeight/clientHeight/scrollTop，避免切入设置页首帧被迫同步重排整页与隐藏对话。
      const keptPage = element.closest<HTMLElement>(
        '[data-testid="kept-page"]',
      );
      const isKeptHidden = () => keptPage?.dataset.visible === "false";

      const syncPinnedAttr = () => {
        const activePin = s.pinned && !s.restore && !s.anchorHold && !held();
        if (activePin) {
          if (element.getAttribute("data-cb-pinned") !== "true") {
            element.setAttribute("data-cb-pinned", "true");
          }
        } else if (element.hasAttribute("data-cb-pinned")) {
          element.removeAttribute("data-cb-pinned");
        }
        return activePin;
      };

      /** 瞬时滚动到指定位置而不改写视口内联 style.scrollBehavior。 */
      const scrollTopInstant = (top: number) => {
        const clamped = Math.max(0, top);
        if (typeof element.scrollTo === "function") {
          element.scrollTo({ top: clamped, behavior: "instant" });
          return;
        }
        element.scrollTop = clamped;
      };

      /** 回到上次那一条；找到了返回 true。 */
      const toRemembered = () => {
        const r = s.restore;
        if (!r?.anchor) return false;
        const row = content.querySelector(
          `[data-message-id="${CSS.escape(r.anchor)}"]`,
        );
        if (!row) return false;
        const ok = scrollToMessage(r.anchor, {
          align: "start",
          behavior: "instant",
          scrollMargin: r.offset,
        });
        const off =
          row.getBoundingClientRect().top -
          element.getBoundingClientRect().top -
          r.offset;
        if (Math.abs(off) > 1) scrollTopInstant(element.scrollTop + off);
        return ok;
      };

      const pinNow = () => {
        scrollMaxCacheRef.current = null;
        if (isKeptHidden()) return;
        syncPinnedAttr();
        if (held()) return;
        if (s.restore) {
          if (toRemembered()) {
            if (!s.hydrating) s.restore = null;
            return;
          }
          if (!s.hydrating) {
            s.restore = null;
            s.pinned = true;
          } else {
            return;
          }
        }
        if (!syncPinnedAttr()) return;
        const max = Math.max(0, element.scrollHeight - element.clientHeight);
        if (Math.abs(element.scrollTop - max) > 0.5) {
          scrollTopInstant(max);
        }
      };

      pinActionRef.current = pinNow;

      let lastScrollInputAt = Number.NEGATIVE_INFINITY;
      let touchLastY: number | null = null;
      let seenTop = element.scrollTop;

      const detach = () => {
        s.pinned = false;
        s.restore = null;
        s.anchorHold = false;
        syncPinnedAttr();
      };

      const onWheel = (event: WheelEvent) => {
        lastScrollInputAt = performance.now();
        if (event.deltaY < 0) detach();
      };
      const onTouchStart = (event: TouchEvent) => {
        touchLastY = event.touches?.[0]?.clientY ?? null;
        lastScrollInputAt = performance.now();
      };
      const onTouchMove = (event: TouchEvent) => {
        lastScrollInputAt = performance.now();
        const y = event.touches?.[0]?.clientY;
        if (typeof y === "number" && touchLastY !== null) {
          const dy = y - touchLastY;
          touchLastY = y;
          // 手指向下拖 = 内容向上滚，脱离底部；手指向紧缩向上拖（滑向底部）不退出 pinned。
          if (dy > 2) detach();
          return;
        }
        detach();
      };
      const onTouchEnd = () => {
        touchLastY = null;
      };
      const onKey = (event: KeyboardEvent) => {
        lastScrollInputAt = performance.now();
        if (
          event.key === "ArrowUp" ||
          event.key === "PageUp" ||
          event.key === "Home" ||
          (event.key === " " && event.shiftKey)
        ) {
          detach();
        }
      };
      const onPointer = (event: PointerEvent) => {
        lastScrollInputAt = performance.now();
        // 按在滚动条上（视口自己，不是里面的消息）= 拖动滚动条脱离底部。
        if (event.target === element) detach();
      };
      const onDetachEvent = () => {
        detach();
      };
      const rootEl = element.parentElement;
      const onRootClick = (event: Event) => {
        const target = event.target;
        if (
          target instanceof Element &&
          target.closest(
            '[data-slot="message-scroller-button"][data-direction="end"]',
          )
        ) {
          s.restore = null;
          s.anchorHold = false;
          if (s.slackPx > 0) setSlack(0);
          s.pinned = true;
          lastScrollInputAt = performance.now();
          syncPinnedAttr();
        }
      };

      let saveTimer: ReturnType<typeof setTimeout> | null = null;
      const write = () => {
        saveTimer = null;
        if (
          !scrollKey ||
          s.hydrating ||
          !element.isConnected ||
          element.clientHeight === 0
        ) {
          return;
        }
        const gap =
          element.scrollHeight - element.scrollTop - element.clientHeight;
        if (gap <= 4) {
          setThreadUi(scrollKey, {
            scroll: {
              atBottom: true,
              spacer: s.slackPx,
              anchor: null,
              offset: 0,
              at: Date.now(),
            },
          });
          return;
        }
        const rows = content.querySelectorAll<HTMLElement>("[data-message-id]");
        if (rows.length === 0) return;
        const top = element.getBoundingClientRect().top;
        let lo = 0;
        let hi = rows.length;
        let match: { row: HTMLElement; boxTop: number } | null = null;
        while (lo < hi) {
          const mid = (lo + hi) >> 1;
          const row = rows[mid];
          if (!row) break;
          const box = row.getBoundingClientRect();
          if (box.width === 0 && box.height === 0) {
            // 遇到隐藏占位行（display: none 等 0x0 盒）退回顺序扫描，确保与全量遍历语义一致
            match = null;
            for (let i = 0; i < rows.length; i += 1) {
              const candidate = rows[i];
              if (!candidate) continue;
              const cBox = candidate.getBoundingClientRect();
              if (cBox.width === 0 && cBox.height === 0) continue;
              if (cBox.bottom > top + 1) {
                match = { row: candidate, boxTop: cBox.top };
                break;
              }
            }
            break;
          }
          if (box.bottom > top + 1) {
            match = { row, boxTop: box.top };
            hi = mid;
          } else {
            lo = mid + 1;
          }
        }
        if (match) {
          setThreadUi(scrollKey, {
            scroll: {
              atBottom: false,
              spacer: 0,
              anchor: match.row.dataset.messageId ?? null,
              offset: Math.round(match.boxTop - top),
              at: Date.now(),
            },
          });
        }
      };
      const save = () => {
        if (!scrollKey || saveTimer !== null) return;
        saveTimer = setTimeout(write, 200);
      };
      finalWrite.current = () => {
        if (saveTimer !== null) clearTimeout(saveTimer);
        saveTimer = null;
        write();
      };

      // 保留同步条件短路：scroll 事件同步回底后立即写入 data-cb-pinned，
      // 将 gap 检查延迟到 rAF 会破坏该同步契约；改为方向判断 + 缓存上界短路，仅在 slack>0 或真实逼近底缘时读布局。
      const onScroll = () => {
        if (isKeptHidden()) return;
        const currentTop = element.scrollTop;
        const movingDown = currentTop > seenTop + 0.5;
        const mayRepin =
          !s.pinned &&
          !s.restore &&
          !s.anchorHold &&
          (movingDown ||
            (currentTop >= seenTop - 0.5 &&
              performance.now() - lastScrollInputAt < 1500)) &&
          !held();
        if (s.slackPx > 0 || mayRepin) {
          const cachedMax = scrollMaxCacheRef.current;
          if (
            s.slackPx === 0 &&
            cachedMax !== null &&
            cachedMax - currentTop > 4
          ) {
            seenTop = currentTop;
            syncPinnedAttr();
            save();
            return;
          }
          const scrollHeight = element.scrollHeight;
          const clientHeight = element.clientHeight;
          const maxScrollTop = scrollHeight - clientHeight;
          scrollMaxCacheRef.current = maxScrollTop;
          if (
            s.slackPx > 0 &&
            currentTop + clientHeight < scrollHeight - s.slackPx - 1
          ) {
            setSlack(0);
          }
          if (mayRepin && maxScrollTop - currentTop <= 4) {
            s.pinned = true;
          }
        }
        seenTop = currentTop;
        syncPinnedAttr();
        save();
      };

      const sizes =
        typeof ResizeObserver === "undefined"
          ? null
          : new ResizeObserver(pinNow);
      if (sizes) {
        try {
          sizes.observe(content, { box: "border-box" });
          sizes.observe(element, { box: "border-box" });
        } catch {
          sizes.observe(content);
          sizes.observe(element);
        }
      }

      /*
       * 「显示更早的消息」恢复锚点时底下不够滚（内容原本不够一屏）：在最后一条下面垫出差的那一截，
       * 「最底」就正好是正在看的行原来的位置（QA #519 r2 P2-1）。同步处理：补行方马上再恢复一次锚点。
       */
      const onAnchorSlack = (event: Event) => {
        const px = (event as CustomEvent<number>).detail;
        if (!(typeof px === "number" && px > 0)) return;
        event.preventDefault();
        scrollMaxCacheRef.current = null;
        setSlack(s.slackPx + px);
        s.anchorHold = true;
        s.pinned = false;
        syncPinnedAttr();
      };

      element.addEventListener("wheel", onWheel, { passive: true });
      element.addEventListener("touchstart", onTouchStart, { passive: true });
      element.addEventListener("touchmove", onTouchMove, { passive: true });
      element.addEventListener("touchend", onTouchEnd, { passive: true });
      element.addEventListener("touchcancel", onTouchEnd, { passive: true });
      element.addEventListener("keydown", onKey);
      element.addEventListener("pointerdown", onPointer);
      element.addEventListener("scroll", onScroll, { passive: true });
      element.addEventListener(TAIL_ANCHOR_SLACK_EVENT, onAnchorSlack);
      element.addEventListener(DETACH_PIN_EVENT, onDetachEvent);
      element.addEventListener(COMPOSER_INSET_SYNC_EVENT, pinNow);
      rootEl?.addEventListener("click", onRootClick);

      // 聊天列表通过 lazyPart 替换骨架屏或从空态首次挂载时，通知已挂载的 ComposerDock 立即同步底部留白与观察器。
      element.dispatchEvent(
        new Event(COMPOSER_INSET_REQUEST_EVENT, { bubbles: true }),
      );
      pinNow();

      return () => {
        pinActionRef.current = null;
        if (saveTimer !== null) clearTimeout(saveTimer);
        finalWrite.current = null;
        sizes?.disconnect();
        element.removeEventListener("wheel", onWheel);
        element.removeEventListener("touchstart", onTouchStart);
        element.removeEventListener("touchmove", onTouchMove);
        element.removeEventListener("touchend", onTouchEnd);
        element.removeEventListener("touchcancel", onTouchEnd);
        element.removeEventListener("keydown", onKey);
        element.removeEventListener("pointerdown", onPointer);
        element.removeEventListener("scroll", onScroll);
        element.removeEventListener(TAIL_ANCHOR_SLACK_EVENT, onAnchorSlack);
        element.removeEventListener(DETACH_PIN_EVENT, onDetachEvent);
        element.removeEventListener(COMPOSER_INSET_SYNC_EVENT, pinNow);
        rootEl?.removeEventListener("click", onRootClick);
      };
    },
  );

  return null;
}

export const SettleAtEnd = memo(SettleAtEndImpl);

/**
 * Decide, once per message, whether it waits its turn.
 *
 * FROZEN PER ID ON PURPOSE. `delay` is a prop on a memoised component, so a value that changed
 * between renders would break the memo that makes the streaming path cheap — and worse, a message
 * whose delay changed could replay its entrance mid-stream. Each id is decided the first time it is
 * seen and never revisited.
 *
 * `settled` flips after the first render that has any items, which is NOT the first render: history
 * is restored asynchronously, so a channel's transcript is empty for a beat. Anything appearing
 * after that is a live turn and is given no delay at all.
 */
export function createFirstPaintDelays() {
  const decided = new Map<string, number>();
  const animated = new Map<string, boolean>();
  let settled = false;

  return {
    seedHistory(items: readonly { id: string }[], isOpening: boolean) {
      if (!settled || isOpening) {
        for (const item of items) {
          if (!decided.has(item.id)) {
            decided.set(item.id, 0);
            animated.set(item.id, false);
          }
        }
      }
    },
    settle() {
      settled = true;
    },
    delayFor(id: string, _index: number, _total: number): number {
      const known = decided.get(id);
      if (known !== undefined) {
        return known;
      }
      decided.set(id, 0);
      animated.set(id, settled);
      return 0;
    },
    animateFor(id: string): boolean {
      return animated.get(id) ?? false;
    },
  };
}

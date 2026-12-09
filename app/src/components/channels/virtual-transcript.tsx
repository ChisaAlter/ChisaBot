import { IconChevronDown, IconChevronUp, IconX } from "@tabler/icons-react";
import {
  type ReactNode,
  type RefObject,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  type CacheSnapshot,
  Virtualizer,
  type VirtualizerHandle,
} from "virtua";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useMessageScroller } from "@/components/ui/message-scroller";
import { useExternalConnection, useWindowEvent } from "@/hooks";
import { MESSAGE_FLASH_CLASS } from "@/lib/channels/focus-message";
import type {
  TranscriptDataLayer,
  TranscriptScrollOptions,
} from "@/lib/chat/transcript-data-layer";
import {
  findTranscriptMatches,
  isPrepend,
  REVEAL_MESSAGE_EVENT,
  stepMatch,
  TranscriptSizeCache,
  VIRTUAL_BUFFER_PX,
} from "@/lib/chat/virtual-transcript";
import {
  getEffectiveHotkey,
  isHotkeyCaptureActive,
  matchesHotkey,
} from "@/lib/hotkeys/hotkeys";
import {
  DURATION_MS,
  preferredScrollBehavior,
  usePresenceMount,
} from "@/lib/motion";
import { cn } from "@/lib/utils";

const refIds = new WeakMap<object, number>();
let nextRefId = 1;

function refKey(value: object): number {
  const existing = refIds.get(value);
  if (existing !== undefined) return existing;
  const created = nextRefId++;
  refIds.set(value, created);
  return created;
}

const DETACH_PIN_EVENT = "chisabot:scroll-detach-pin";

/**
 * 长对话虚拟化的渲染层（jank P3-3，flag `virtualTranscript` 后面）。
 *
 * 结构：滚动容器还是原来的 `MessageScrollerViewport`（贴底态由 SettleAtEnd 维护 `data-cb-pinned="true"`，
 * 回到底部按钮、键盘都照旧），里面除了末尾常驻的几行，其余的行交给 virtua 的 `Virtualizer`。
 * - 行高：virtua 用 ResizeObserver 实测；离开时把快照按会话 key + 消息 id 存进 `transcriptSizeCache`，切回复用。
 * - 前插历史：第一行往后挪了就开 `shift`，视口内容不动（tail-first 的补行 / scrollHeight 补偿整条不走）。
 * - 贴底冲突防护：视口处于 `data-cb-pinned="true"` 时抑制 virtua 内部重测触发的反向 scrollTo/scrollBy 重定位，
 *   并在 `onResize` 时强制同步锁底，消除 `±188px` 回弹。
 */

export type VirtualCell = { id: string; node: ReactNode };

/** 全局一份：按会话 key 存行高快照。KeepAlive（P1-3）卸载会话时调 `release(key)`。 */
export const transcriptSizeCache = new TranscriptSizeCache<CacheSnapshot>();

/** 每个 cell 下面补的间距，等于 `MessageScrollerContent` 的 gap-5（20px）。 */
const CELL_CLASS = "min-w-0 pb-5";

export function VirtualTranscriptRows({
  cells,
  scrollKey,
  viewportRef,
  handleRef,
  layoutKey,
}: {
  cells: readonly VirtualCell[];
  scrollKey: string;
  viewportRef: RefObject<HTMLElement | null>;
  handleRef: RefObject<VirtualizerHandle | null>;
  /** 虚拟列表上面的东西变了（置顶提示出现 / 消失）时换值，重新量 startMargin。 */
  layoutKey?: unknown;
}) {
  const ids = useMemo(() => cells.map((cell) => cell.id), [cells]);
  const previousIds = useRef<readonly string[]>(ids);
  const shift = isPrepend(previousIds.current, ids);
  useLayoutEffect(() => {
    previousIds.current = ids;
  });

  // 只在挂上时取一次：之后 virtua 自己维护。
  const [cache] = useState(() => transcriptSizeCache.restore(scrollKey, ids));

  // 卸载（换对话 / KeepAlive 淘汰之前）时存快照。
  const idsRef = useRef(ids);
  idsRef.current = ids;
  useLayoutEffect(() => {
    return () => {
      const handle = handleRef.current;
      if (!handle) return;
      transcriptSizeCache.save(scrollKey, idsRef.current, handle.cache, (i) =>
        handle.getItemSize(i),
      );
    };
  }, [scrollKey, handleRef]);

  // 虚拟列表顶上到滚动内容顶上的距离（上面有 padding / 置顶提示）。只在挂上和上面变了时量。
  const boxRef = useRef<HTMLDivElement | null>(null);
  const [startMargin, setStartMargin] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: layoutKey 变了布局可能挪动，要重测顶部偏移
  useLayoutEffect(() => {
    const box = boxRef.current;
    const viewport = viewportRef.current;
    if (!box || !viewport) return;
    const top =
      box.getBoundingClientRect().top -
      viewport.getBoundingClientRect().top +
      viewport.scrollTop;
    const next = Math.max(0, Math.round(top));
    setStartMargin((m) => (m === next ? m : next));
  }, [viewportRef, layoutKey]);

  const syncPinnedBottom = useCallback(() => {
    const vp = viewportRef.current;
    if (vp?.getAttribute("data-cb-pinned") !== "true") return;
    const max = Math.max(0, vp.scrollHeight - vp.clientHeight);
    if (Math.abs(vp.scrollTop - max) > 0.5) {
      vp.scrollTop = max;
    }
  }, [viewportRef]);

  useLayoutEffect(() => {
    syncPinnedBottom();
  });

  useExternalConnection(refKey(viewportRef), () => {
    const vp = viewportRef.current;
    if (!vp) return;
    const hasOwnScrollTo = Object.hasOwn(vp, "scrollTo");
    const hasOwnScrollBy = Object.hasOwn(vp, "scrollBy");
    const origScrollTo = vp.scrollTo;
    const origScrollBy = vp.scrollBy;
    const pinned = () => vp.getAttribute("data-cb-pinned") === "true";

    if (typeof origScrollTo === "function") {
      const wrappedScrollTo: typeof vp.scrollTo = (
        optionsOrX?: ScrollToOptions | number,
        y?: number,
      ) => {
        if (pinned()) {
          const top =
            typeof optionsOrX === "object" && optionsOrX !== null
              ? optionsOrX.top
              : typeof y === "number"
                ? y
                : undefined;
          const max = Math.max(0, vp.scrollHeight - vp.clientHeight);
          if (typeof top === "number" && top < max - 1) {
            if (Math.abs(vp.scrollTop - max) > 0.5) vp.scrollTop = max;
            return;
          }
        }
        Reflect.apply(
          origScrollTo,
          vp,
          typeof optionsOrX === "number" ? [optionsOrX, y ?? 0] : [optionsOrX],
        );
      };
      vp.scrollTo = wrappedScrollTo;
    }

    if (typeof origScrollBy === "function") {
      const wrappedScrollBy: typeof vp.scrollBy = (
        optionsOrX?: ScrollToOptions | number,
        y?: number,
      ) => {
        if (pinned()) {
          const max = Math.max(0, vp.scrollHeight - vp.clientHeight);
          if (Math.abs(vp.scrollTop - max) > 0.5) vp.scrollTop = max;
          return;
        }
        Reflect.apply(
          origScrollBy,
          vp,
          typeof optionsOrX === "number" ? [optionsOrX, y ?? 0] : [optionsOrX],
        );
      };
      vp.scrollBy = wrappedScrollBy;
    }

    return () => {
      if (typeof origScrollTo === "function") {
        if (hasOwnScrollTo) vp.scrollTo = origScrollTo;
        else Reflect.deleteProperty(vp, "scrollTo");
      }
      if (typeof origScrollBy === "function") {
        if (hasOwnScrollBy) vp.scrollBy = origScrollBy;
        else Reflect.deleteProperty(vp, "scrollBy");
      }
    };
  });

  return (
    <div
      ref={boxRef}
      className="min-w-0"
      data-testid="virtual-transcript"
      data-virtual-rows={cells.length}
    >
      <Virtualizer
        bufferSize={VIRTUAL_BUFFER_PX}
        cache={cache}
        data={cells as VirtualCell[]}
        onResize={syncPinnedBottom}
        ref={handleRef}
        scrollRef={viewportRef}
        shift={shift}
        startMargin={startMargin}
      >
        {(cell) => (
          <div className={CELL_CLASS} data-virtual-cell={cell.id} key={cell.id}>
            {cell.node}
          </div>
        )}
      </Virtualizer>
    </div>
  );
}

/**
 * virtua 版的 TranscriptDataLayer（与 #446 的 `useTailFirstDataLayer` 同一接口），必须在
 * `MessageScrollerProvider` 里面调。
 * - prependHistory：数据层已经把整段给了渲染层，virtua 只挂视口附近的行，所以这里不需要扩窗；
 *   真正的前插（items 第一行变了）由 `shift` 保位。
 * - scrollToBottom：最后一行常驻在滚动容器里，交给原来的 scrollToEnd（§94 留白逻辑不变）。
 * - scrollToMessage：先 id → index；在虚拟列表里的用 scrollToIndex，常驻的交给原来的 scrollToMessage。
 */
export function useVirtuaDataLayer<Row extends { id: string }>(
  items: readonly Row[],
  virtualIds: readonly string[],
  handleRef: RefObject<VirtualizerHandle | null>,
  viewportRef?: RefObject<HTMLElement | null>,
): TranscriptDataLayer<Row> {
  const { scrollToEnd, scrollToMessage } = useMessageScroller();
  const indexRef = useRef(new Map<string, number>());
  indexRef.current = useMemo(() => {
    const map = new Map<string, number>();
    for (const [i, id] of virtualIds.entries()) map.set(id, i);
    return map;
  }, [virtualIds]);
  const prependHistory = useCallback(() => {}, []);
  return useMemo(
    () => ({
      items,
      prependHistory,
      scrollToBottom: (options?: TranscriptScrollOptions) =>
        scrollToEnd(options),
      scrollToMessage: (id: string, options?: TranscriptScrollOptions) => {
        viewportRef?.current?.dispatchEvent(new Event(DETACH_PIN_EVENT));
        const index = indexRef.current.get(id);
        const handle = handleRef.current;
        if (index !== undefined && handle) {
          handle.scrollToIndex(index, {
            align:
              options?.align === "nearest"
                ? "nearest"
                : (options?.align ?? "center"),
            smooth:
              preferredScrollBehavior(options?.behavior ?? "auto") === "smooth",
          });
          return true;
        }
        return scrollToMessage(id, options);
      },
    }),
    [items, prependHistory, scrollToEnd, scrollToMessage, handleRef, viewportRef],
  );
}

/** 应用内搜索里当前命中的那一行带的标记（高亮复用 `message-flash`，不加新样式）。 */
export const FIND_CURRENT_ATTR = "data-find-current";

/**
 * 会话内 Ctrl+F（只在虚拟化打开时拦截：未挂载的行浏览器搜不到）。
 * 在数据里搜，命中后经数据层滚到那一行（未挂载返回 false 就下一帧重试），再给那一行闪一下高亮。
 */
export function TranscriptFindBar<Row extends { id: string }>({
  dataLayer,
  textOf,
  viewportRef,
  onClose,
  leaving = false,
}: {
  dataLayer: TranscriptDataLayer<Row>;
  textOf: (row: Row) => string | null;
  viewportRef: RefObject<HTMLElement | null>;
  onClose: () => void;
  leaving?: boolean;
}) {
  const [query, setQuery] = useState("");
  const hits = useMemo(
    () => findTranscriptMatches(dataLayer.items, query, textOf),
    [dataLayer.items, query, textOf],
  );
  // 搜索词变了从最新（最下面）那条开始，和浏览器从视口附近开始的手感接近。
  const [prevHits, setPrevHits] = useState(hits);
  const [current, setCurrent] = useState(hits.length > 0 ? hits.length - 1 : -1);
  if (prevHits !== hits) {
    setPrevHits(hits);
    setCurrent(hits.length > 0 ? hits.length - 1 : -1);
  }

  const target = current >= 0 ? hits[current] : undefined;
  const layerRef = useRef(dataLayer);
  layerRef.current = dataLayer;
  useExternalConnection(
    target !== undefined ? `${target}\0${refKey(viewportRef)}` : false,
    (_key, signal) => {
      if (!target) return;
      let frame = 0;
      let tries = 0;
      let marked: HTMLElement | null = null;
      let flashTimer: ReturnType<typeof setTimeout> | undefined;
      const mark = () => {
        if (signal.aborted) return;
        const row = viewportRef.current?.querySelector<HTMLElement>(
          `[data-message-id="${CSS.escape(target)}"]`,
        );
        if (!row) {
          if (tries++ < 30) frame = requestAnimationFrame(attempt);
          return;
        }
        marked = row;
        row.setAttribute(FIND_CURRENT_ATTR, "");
        row.classList.remove(MESSAGE_FLASH_CLASS);
        void row.offsetWidth;
        row.classList.add(MESSAGE_FLASH_CLASS);
        flashTimer = setTimeout(
          () => row.classList.remove(MESSAGE_FLASH_CLASS),
          2400,
        );
      };
      const attempt = () => {
        if (signal.aborted) return;
        if (!layerRef.current.scrollToMessage(target, { align: "center" })) {
          if (tries++ < 30) frame = requestAnimationFrame(attempt);
          return;
        }
        frame = requestAnimationFrame(mark);
      };
      attempt();
      return () => {
        cancelAnimationFrame(frame);
        if (flashTimer) clearTimeout(flashTimer);
        marked?.removeAttribute(FIND_CURRENT_ATTR);
        marked?.classList.remove(MESSAGE_FLASH_CLASS);
      };
    },
  );

  const step = (delta: 1 | -1) =>
    setCurrent((c) => stepMatch(c, hits.length, delta));

  return (
    <search
      aria-hidden={leaving || undefined}
      aria-label="在对话中查找"
      className={cn(
        "absolute top-12 right-4 z-find-bar flex items-center gap-1 rounded-xl border border-[var(--line-strong)] p-1 shadow-sm transition-[opacity,transform] duration-150 ease-out motion-reduce:transition-none",
        leaving ? "pointer-events-none -translate-y-1 opacity-0" : "ch-content-enter",
      )}
      data-surface="elevated"
      data-testid={leaving ? undefined : "transcript-find"}
      inert={leaving}
    >
      <Input
        aria-label="查找"
        autoFocus
        className="h-7 w-48"
        onChange={(event) => setQuery(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            onClose();
          } else if (event.key === "Enter") {
            event.preventDefault();
            step(event.shiftKey ? 1 : -1);
          }
        }}
        placeholder="在对话中查找"
        value={query}
      />
      <span
        aria-live="polite"
        className="min-w-12 text-center text-muted-foreground text-xs tabular-nums"
        data-testid="transcript-find-count"
      >
        {query.trim()
          ? `${hits.length === 0 ? 0 : current + 1}/${hits.length}`
          : ""}
      </span>
      <Button
        aria-label="上一个"
        disabled={hits.length === 0}
        onClick={() => step(-1)}
        size="icon-sm"
        variant="ghost"
      >
        <IconChevronUp />
      </Button>
      <Button
        aria-label="下一个"
        disabled={hits.length === 0}
        onClick={() => step(1)}
        size="icon-sm"
        variant="ghost"
      >
        <IconChevronDown />
      </Button>
      <Button
        aria-label="关闭查找"
        onClick={onClose}
        size="icon-sm"
        variant="ghost"
      >
        <IconX />
      </Button>
    </search>
  );
}

/** 这段对话可见（不是 KeepAlive 藏起来的那几段）时，按「对话内查找」快捷键打开应用内搜索。 */
export function useFindShortcut(
  enabled: boolean,
  viewportRef: RefObject<HTMLElement | null>,
  open: () => void,
) {
  useWindowEvent(
    "keydown",
    enabled
      ? (event: KeyboardEvent) => {
          if (
            isHotkeyCaptureActive() ||
            event.isComposing ||
            event.keyCode === 229
          ) {
            return;
          }
          if (!matchesHotkey(event, getEffectiveHotkey("find-in-chat"))) return;
          const viewport = viewportRef.current;
          // KeepAlive 藏起来的会话带 inert（P1-3），不抢。
          if (!viewport?.isConnected || viewport.closest("[inert],[hidden]"))
            return;
          event.preventDefault();
          open();
        }
      : null,
  );
}

/**
 * 非虚拟化场景下的 TranscriptDataLayer：直接委托给 `MessageScroller`，当目标消息尚未挂载（tail-first 尾窗）时
 * 触发 `onRequestAllHistory` 展开历史，让普通会话也能完整支持 `Ctrl/⌘+F` 查找与引用定位。
 */
export function useStandardDataLayer<Row extends { id: string }>(
  items: readonly Row[],
  viewportRef?: RefObject<HTMLElement | null>,
  onRequestAllHistory?: () => void,
): TranscriptDataLayer<Row> {
  const { scrollToEnd, scrollToMessage } = useMessageScroller();
  const requestAllRef = useRef(onRequestAllHistory);
  requestAllRef.current = onRequestAllHistory;
  const prependHistory = useCallback(() => {
    requestAllRef.current?.();
  }, []);
  return useMemo(
    () => ({
      items,
      prependHistory,
      scrollToBottom: (options?: TranscriptScrollOptions) =>
        scrollToEnd(options),
      scrollToMessage: (id: string, options?: TranscriptScrollOptions) => {
        viewportRef?.current?.dispatchEvent(new Event(DETACH_PIN_EVENT));
        if (scrollToMessage(id, options)) return true;
        requestAllRef.current?.();
        return false;
      },
    }),
    [items, prependHistory, scrollToEnd, scrollToMessage, viewportRef],
  );
}

/**
 * 挂在 `MessageScroller` 内的统一查找与定位控制器：解耦虚拟化开关，普通会话与虚拟化长会话均可 `Ctrl/⌘+F` 查找，
 * 同时接管 `?message=` 的 `REVEAL_MESSAGE_EVENT` 定位。
 */
export function TranscriptFindControls<Row extends { id: string }>({
  items,
  virtual = false,
  virtualIds,
  handleRef,
  viewportRef,
  layerRef,
  textOf,
  onRequestAllHistory,
}: {
  items: readonly Row[];
  virtual?: boolean;
  virtualIds: readonly string[];
  handleRef: RefObject<VirtualizerHandle | null>;
  viewportRef: RefObject<HTMLElement | null>;
  layerRef: { current: TranscriptDataLayer<Row> | null };
  textOf: (row: Row) => string | null;
  onRequestAllHistory?: () => void;
}) {
  const virtuaLayer = useVirtuaDataLayer(
    items,
    virtualIds,
    handleRef,
    viewportRef,
  );
  const standardLayer = useStandardDataLayer(
    items,
    viewportRef,
    onRequestAllHistory,
  );
  const dataLayer = virtual ? virtuaLayer : standardLayer;
  layerRef.current = dataLayer;
  useExternalConnection(refKey(layerRef), () => () => {
    layerRef.current = null;
  });
  useWindowEvent(REVEAL_MESSAGE_EVENT, (event) => {
    const id = (event as CustomEvent<{ messageId?: string }>).detail?.messageId;
    const layer = layerRef.current;
    if (id && layer?.items.some((item) => item.id === id))
      layer.scrollToMessage(id, { align: "center" });
  });
  const [findOpen, setFindOpen] = useState(false);
  const findPresence = usePresenceMount(findOpen, DURATION_MS.exit);
  const openFind = useCallback(() => setFindOpen(true), []);
  useFindShortcut(true, viewportRef, openFind);
  return findPresence.mounted ? (
    <TranscriptFindBar
      dataLayer={dataLayer}
      leaving={!findOpen}
      onClose={() => setFindOpen(false)}
      textOf={textOf}
      viewportRef={viewportRef}
    />
  ) : null;
}

/** 兼容导出：虚拟化控制包装器，委托至统一 `TranscriptFindControls`。 */
export function VirtualTranscriptControls<Row extends { id: string }>(props: {
  items: readonly Row[];
  virtualIds: readonly string[];
  handleRef: RefObject<VirtualizerHandle | null>;
  viewportRef: RefObject<HTMLElement | null>;
  layerRef: { current: TranscriptDataLayer<Row> | null };
  textOf: (row: Row) => string | null;
}) {
  return <TranscriptFindControls {...props} virtual />;
}

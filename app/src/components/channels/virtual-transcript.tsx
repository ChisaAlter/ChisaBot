import {
  IconAlertTriangle,
  IconChevronDown,
  IconChevronUp,
  IconList,
  IconX,
} from "@tabler/icons-react";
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
import {
  highlightParts,
  useChannelInThreadSearch,
} from "@/lib/channels/search";
import { getFollowScrollInflation } from "@/lib/chat/follow-spring";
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
import { isComposing } from "@/lib/composing";
import {
  getEffectiveHotkey,
  isHotkeyCaptureActive,
  matchesHotkey,
} from "@/lib/hotkeys/hotkeys";
import { t, useT } from "@/lib/i18n";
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
const ZERO_VIEWPORT_REVEAL_EVENT = "chisabot:virtual-zero-reveal";
/** 无布局引擎（如 Happy DOM / 0px 视口）下的有界尾窗兜底行数，保证长对话仍虚拟裁剪且最近消息立即可见。 */
export const ZERO_VIEWPORT_FALLBACK_ROWS = 24;

/**
 * 长对话虚拟化的渲染层（jank P3-3，flag `virtualTranscript` 后面）。
 *
 * 结构：滚动容器还是原来的 `MessageScrollerViewport`（贴底态由 SettleAtEnd 维护 `data-cb-pinned="true"`，
 * 回到底部按钮、键盘都照旧），里面除了末尾常驻的几行，其余的行交给 virtua 的 `Virtualizer`。
 * - 行高：virtua 用 ResizeObserver 实测；离开时把快照按会话 key + 消息 id 存进 `transcriptSizeCache`，切回复用。
 * - 前插历史：第一行往后挪了就开 `shift`，视口内容不动（tail-first 的补行 / scrollHeight 补偿整条不走）。
 * - 贴底态校准：移除空依赖 `useLayoutEffect`，仅在真实布局/行数变更与 `onResize` 回调时瞬时贴底；
 *   保留 `data-cb-pinned="true"` 下的 `vp.scrollTo` / `vp.scrollBy` 拦截以防 `virtua` 内部重测反向回弹，
 *   并满足 `virtual-transcript-and-keep-alive.test.tsx` 的显式断言。
 */

export type VirtualCell = { id: string; node: ReactNode };

/** 全局一份：按会话 key 存行高快照。KeepAlive（P1-3）卸载会话时调 `release(key)`。 */
export const transcriptSizeCache = new TranscriptSizeCache<CacheSnapshot>();

/** 虚拟行和直接渲染的消息共用同一间距。 */
const CELL_CLASS = "min-w-0 pb-[var(--turn-gap,20px)]";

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

  // 视口零高兜底（Happy DOM / 无布局引擎或初始 0px 容器）：
  // 真实浏览器 clientHeight > 0 保持原生 virtua 零额外挂载；零高环境下切换为有界可见尾窗并监听高度恢复。
  const [hasViewportLayout, setHasViewportLayout] = useState(true);
  const [revealedId, setRevealedId] = useState<string | null>(null);
  const resolveViewport = useCallback(
    () =>
      viewportRef.current ??
      boxRef.current?.closest<HTMLElement>(
        '[data-slot="message-scroller-viewport"]',
      ) ??
      null,
    [viewportRef],
  );
  useLayoutEffect(() => {
    const vp = resolveViewport();
    if (!vp) return;
    if (vp.clientHeight > 0 || (handleRef.current?.viewportSize ?? 0) > 0) {
      setHasViewportLayout(true);
      return;
    }
    setHasViewportLayout(false);
  }, [resolveViewport, handleRef]);

  useExternalConnection(
    hasViewportLayout ? false : `zero-vp:${refKey(viewportRef)}`,
    () => {
      const vp = resolveViewport();
      if (!vp) return;
      const onReveal = (event: Event) => {
        const id = (event as CustomEvent<{ id?: string }>).detail?.id;
        if (typeof id === "string" && id) setRevealedId(id);
      };
      vp.addEventListener(ZERO_VIEWPORT_REVEAL_EVENT, onReveal);
      let ro: ResizeObserver | null = null;
      if (typeof ResizeObserver === "function") {
        ro = new ResizeObserver((entries) => {
          const entry = entries[entries.length - 1];
          const h =
            entry?.contentRect?.height ??
            entry?.borderBoxSize?.[0]?.blockSize ??
            vp.clientHeight;
          if (h > 0 || vp.clientHeight > 0) {
            setHasViewportLayout(true);
          }
        });
        ro.observe(vp);
      }
      return () => {
        vp.removeEventListener(ZERO_VIEWPORT_REVEAL_EVENT, onReveal);
        ro?.disconnect();
      };
    },
  );

  const fallbackCells = useMemo(() => {
    if (hasViewportLayout || cells.length === 0) return null;
    const start = Math.max(0, cells.length - ZERO_VIEWPORT_FALLBACK_ROWS);
    const slice = cells.slice(start);
    if (revealedId) {
      const revealedIndex = cells.findIndex((c) => c.id === revealedId);
      if (revealedIndex >= 0 && revealedIndex < start) {
        return [cells[revealedIndex] as VirtualCell, ...slice];
      }
    }
    return slice;
  }, [hasViewportLayout, cells, revealedId]);

  const syncPinnedBottom = useCallback(() => {
    const vp = viewportRef.current;
    if (vp?.getAttribute("data-cb-pinned") !== "true") return;
    const max = Math.max(
      0,
      vp.scrollHeight - vp.clientHeight - getFollowScrollInflation(vp),
    );
    if (Math.abs(vp.scrollTop - max) > 0.5) {
      if (typeof vp.scrollTo === "function") {
        vp.scrollTo({ top: max, behavior: "instant" });
      } else {
        vp.scrollTop = max;
      }
    }
  }, [viewportRef]);

  const tailId = ids.length > 0 ? ids[ids.length - 1] : undefined;
  // biome-ignore lint/correctness/useExhaustiveDependencies: 仅在行数、末行 ID、layoutKey 或视口布局态真实变化时校准贴底
  useLayoutEffect(() => {
    syncPinnedBottom();
  }, [ids.length, tailId, layoutKey, hasViewportLayout, syncPinnedBottom]);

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
          const max = Math.max(
            0,
            vp.scrollHeight - vp.clientHeight - getFollowScrollInflation(vp),
          );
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
          const max = Math.max(
            0,
            vp.scrollHeight - vp.clientHeight - getFollowScrollInflation(vp),
          );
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
      {hasViewportLayout ? (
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
            <div
              className={CELL_CLASS}
              data-virtual-cell={cell.id}
              key={cell.id}
            >
              {cell.node}
            </div>
          )}
        </Virtualizer>
      ) : (
        <div data-virtual-fallback="zero-viewport">
          {fallbackCells?.map((cell) => (
            <div
              className={CELL_CLASS}
              data-virtual-cell={cell.id}
              key={cell.id}
            >
              {cell.node}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * virtua 版的 TranscriptDataLayer，必须在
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
        if (index !== undefined && viewportRef?.current) {
          viewportRef.current.dispatchEvent(
            new CustomEvent(ZERO_VIEWPORT_REVEAL_EVENT, {
              detail: { id, index },
            }),
          );
          return true;
        }
        return scrollToMessage(id, options);
      },
    }),
    [
      items,
      prependHistory,
      scrollToEnd,
      scrollToMessage,
      handleRef,
      viewportRef,
    ],
  );
}

/** 应用内搜索里当前命中的那一行带的标记（高亮复用 `message-flash`，不加新样式）。 */
export const FIND_CURRENT_ATTR = "data-find-current";

export type TranscriptFindHit = {
  id: string;
  snippet: string;
  highlight?: { start: number; end: number };
  role?: string | null;
  createdAt?: string | null;
  approximateTimestamp?: boolean;
  loaded: boolean;
};

function localSnippetAround(
  text: string,
  query: string,
  radius = 36,
): { snippet: string; highlight: { start: number; end: number } } {
  const clean = text.replace(/\s+/g, " ").trim();
  const lower = clean.toLocaleLowerCase();
  const needle = query.trim().toLocaleLowerCase();
  const at = needle ? lower.indexOf(needle) : -1;
  if (at < 0) {
    const snippet =
      clean.length > radius * 2 ? `${clean.slice(0, radius * 2)}…` : clean;
    return { snippet, highlight: { start: 0, end: 0 } };
  }
  const start = Math.max(0, at - radius);
  const end = Math.min(clean.length, at + needle.length + radius);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < clean.length ? "…" : "";
  const slice = clean.slice(start, end);
  const snippet = `${prefix}${slice}${suffix}`;
  const hi = snippet.toLocaleLowerCase().indexOf(needle);
  return {
    snippet,
    highlight:
      hi >= 0
        ? { start: hi, end: hi + needle.length }
        : { start: prefix.length, end: prefix.length + needle.length },
  };
}

function formatHitTimestamp(
  iso: string | null | undefined,
  approximate?: boolean,
): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  const base = sameDay
    ? `${hh}:${mm}`
    : `${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")} ${hh}:${mm}`;
  return approximate ? t("find.approxTime", { time: base }) : base;
}

function roleLabelOf(role: string | null | undefined): string {
  if (role === "user") return t("find.roleUser");
  if (role === "assistant") return t("find.roleAssistant");
  return "";
}

/**
 * 会话内 Ctrl+F：即时扫描已加载窗口，并在提供 `channelId` 时并行防抖查询服务端全量历史。
 * 选中未加载的早期命中时，先通过 `onLoadMessageWindow` 拉取锚点窗口，再滚动并闪烁高亮。
 */
export function TranscriptFindBar<Row extends { id: string }>({
  dataLayer,
  textOf,
  viewportRef,
  onClose,
  leaving = false,
  channelId,
  onLoadMessageWindow,
}: {
  dataLayer: TranscriptDataLayer<Row>;
  textOf: (row: Row) => string | null;
  viewportRef: RefObject<HTMLElement | null>;
  onClose: () => void;
  leaving?: boolean;
  channelId?: string;
  onLoadMessageWindow?: (messageId: string) => Promise<boolean>;
}) {
  useT();
  const [query, setQuery] = useState("");
  const [listOpen, setListOpen] = useState(false);
  const trimmedQuery = query.trim();

  const loadedIds = useMemo(
    () => new Set(dataLayer.items.map((item) => item.id)),
    [dataLayer.items],
  );

  const localHits = useMemo<TranscriptFindHit[]>(() => {
    if (!trimmedQuery) return [];
    const matchedIds = findTranscriptMatches(
      dataLayer.items,
      trimmedQuery,
      textOf,
    );
    if (matchedIds.length === 0) return [];
    const byId = new Map(dataLayer.items.map((item) => [item.id, item]));
    return matchedIds.map((id) => {
      const row = byId.get(id);
      const rawText = row ? (textOf(row) ?? "") : "";
      const { snippet, highlight } = localSnippetAround(rawText, trimmedQuery);
      const maybeRole =
        row && typeof row === "object" && "role" in row
          ? String((row as { role?: unknown }).role ?? "")
          : null;
      return {
        id,
        snippet,
        highlight,
        role: maybeRole || null,
        loaded: true,
      };
    });
  }, [dataLayer.items, trimmedQuery, textOf]);

  const serverSearch = useChannelInThreadSearch(channelId, query);
  const hasServerData =
    Boolean(channelId) &&
    trimmedQuery.length > 0 &&
    serverSearch.debouncedQuery === trimmedQuery &&
    serverSearch.data !== undefined;

  const hits = useMemo<TranscriptFindHit[]>(() => {
    if (!trimmedQuery) return [];
    if (!hasServerData || !serverSearch.data) return localHits;
    const merged: TranscriptFindHit[] = [];
    const seen = new Set<string>();
    // 服务端按最新到最旧返回，反转为旧→新，与本地 findTranscriptMatches 顺序一致。
    const chronological = [...serverSearch.data.hits].reverse();
    for (const hit of chronological) {
      if (!hit.messageId || seen.has(hit.messageId)) continue;
      seen.add(hit.messageId);
      merged.push({
        id: hit.messageId,
        snippet: hit.snippet,
        highlight: hit.highlight,
        role: hit.role,
        createdAt: hit.createdAt,
        approximateTimestamp: hit.approximateTimestamp,
        loaded: loadedIds.has(hit.messageId),
      });
    }
    for (const local of localHits) {
      if (seen.has(local.id)) continue;
      seen.add(local.id);
      merged.push(local);
    }
    return merged;
  }, [trimmedQuery, hasServerData, serverSearch.data, localHits, loadedIds]);

  const displayTotal = hasServerData
    ? Math.max(hits.length, serverSearch.data?.total ?? 0)
    : hits.length;

  const fallbackNotice = useMemo(() => {
    if (!channelId || !trimmedQuery) return null;
    if (
      serverSearch.debouncedQuery === trimmedQuery &&
      serverSearch.isError &&
      !serverSearch.isSearching
    ) {
      return t("find.serverUnavailable");
    }
    if (hasServerData && serverSearch.data?.backfillComplete === false) {
      return t("find.backfillPending");
    }
    return null;
  }, [
    channelId,
    trimmedQuery,
    serverSearch.debouncedQuery,
    serverSearch.isError,
    serverSearch.isSearching,
    hasServerData,
    serverSearch.data?.backfillComplete,
  ]);

  const hitIdsKey = useMemo(() => hits.map((h) => h.id).join("\0"), [hits]);
  const [prevQuery, setPrevQuery] = useState(trimmedQuery);
  const [prevHitIdsKey, setPrevHitIdsKey] = useState(hitIdsKey);
  const [current, setCurrent] = useState(
    hits.length > 0 ? hits.length - 1 : -1,
  );

  if (prevQuery !== trimmedQuery) {
    setPrevQuery(trimmedQuery);
    setPrevHitIdsKey(hitIdsKey);
    setCurrent(hits.length > 0 ? hits.length - 1 : -1);
  } else if (prevHitIdsKey !== hitIdsKey) {
    const prevTargetId =
      current >= 0 ? prevHitIdsKey.split("\0")[current] : undefined;
    setPrevHitIdsKey(hitIdsKey);
    if (prevTargetId) {
      const nextIndex = hits.findIndex((h) => h.id === prevTargetId);
      setCurrent(
        nextIndex >= 0 ? nextIndex : hits.length > 0 ? hits.length - 1 : -1,
      );
    } else {
      setCurrent(hits.length > 0 ? hits.length - 1 : -1);
    }
  }

  const activeHit = current >= 0 ? hits[current] : undefined;
  const target = activeHit?.id;
  const layerRef = useRef(dataLayer);
  layerRef.current = dataLayer;
  const loadWindowRef = useRef(onLoadMessageWindow);
  loadWindowRef.current = onLoadMessageWindow;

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
          if (tries++ < 45) frame = requestAnimationFrame(attempt);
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
          if (tries++ < 45) frame = requestAnimationFrame(attempt);
          return;
        }
        frame = requestAnimationFrame(mark);
      };
      const isLoaded = layerRef.current.items.some(
        (item) => item.id === target,
      );
      if (!isLoaded && loadWindowRef.current) {
        void loadWindowRef.current(target).then(() => {
          if (!signal.aborted) {
            frame = requestAnimationFrame(attempt);
          }
        });
      } else {
        attempt();
      }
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
      aria-label={t("find.inConversation")}
      className={cn(
        "absolute top-12 right-4 z-find-bar flex flex-col items-end gap-1.5 transition-[opacity,transform] duration-150 ease-out motion-reduce:transition-none",
        leaving
          ? "pointer-events-none -translate-y-1 opacity-0"
          : "ch-content-enter",
      )}
      data-testid={leaving ? undefined : "transcript-find"}
      inert={leaving}
    >
      <div
        className="flex items-center gap-1 rounded-xl border border-[var(--line-strong)] p-1 shadow-sm"
        data-surface="elevated"
      >
        <Input
          aria-label={t("find.find")}
          autoFocus
          className="h-7 w-44"
          dir="auto"
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              if (listOpen) {
                setListOpen(false);
              } else {
                onClose();
              }
            } else if (event.key === "Enter") {
              event.preventDefault();
              step(event.shiftKey ? 1 : -1);
            }
          }}
          placeholder={t("find.inConversation")}
          value={query}
        />
        <span
          aria-live="polite"
          className="min-w-12 text-center text-muted-foreground text-xs tabular-nums"
          data-testid="transcript-find-count"
        >
          {trimmedQuery
            ? `${hits.length === 0 ? 0 : current + 1}/${displayTotal}`
            : ""}
        </span>
        <Button
          aria-label={t("find.previous")}
          disabled={hits.length === 0}
          onClick={() => step(-1)}
          size="icon-sm"
          variant="ghost"
        >
          <IconChevronUp />
        </Button>
        <Button
          aria-label={t("find.next")}
          disabled={hits.length === 0}
          onClick={() => step(1)}
          size="icon-sm"
          variant="ghost"
        >
          <IconChevronDown />
        </Button>
        <Button
          aria-expanded={listOpen}
          aria-label={t("find.matchList")}
          className={cn(
            listOpen && "bg-primary/15 text-primary hover:bg-primary/20",
          )}
          data-testid="transcript-find-list-toggle"
          disabled={!trimmedQuery || hits.length === 0}
          onClick={() => setListOpen((prev) => !prev)}
          size="icon-sm"
          variant="ghost"
        >
          <IconList />
        </Button>
        <Button
          aria-label={t("find.close")}
          onClick={onClose}
          size="icon-sm"
          variant="ghost"
        >
          <IconX />
        </Button>
      </div>

      {fallbackNotice ? (
        <div
          className="flex items-center gap-1.5 rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-1 text-[11px] text-amber-800 dark:text-amber-200"
          data-testid="transcript-find-notice"
          role="status"
        >
          <IconAlertTriangle className="size-3.5 shrink-0" />
          <span>{fallbackNotice}</span>
        </div>
      ) : null}

      {listOpen && trimmedQuery && hits.length > 0 ? (
        <section
          aria-label={t("find.matchMessages")}
          className="w-[360px] max-w-[calc(100vw-2rem)] rounded-xl border border-[var(--line-strong)] p-1.5 shadow-md"
          data-surface="elevated"
          data-testid="transcript-find-popover"
        >
          <div className="flex items-center justify-between px-2.5 py-1 text-[11px] text-muted-foreground">
            <span>{t("find.matchesHeader")}</span>
            <span className="tabular-nums">
              {`${hits.length === 0 ? 0 : current + 1} / ${displayTotal}`}
            </span>
          </div>
          <div className="mt-1 max-h-72 space-y-0.5 overflow-y-auto scrollbar-thin">
            {hits.map((hit, index) => {
              const isSelected = index === current;
              const parts = highlightParts(hit.snippet, hit.highlight);
              const roleLabel = roleLabelOf(hit.role);
              const ts = formatHitTimestamp(
                hit.createdAt,
                hit.approximateTimestamp,
              );
              return (
                <button
                  className={cn(
                    "w-full rounded-lg px-2.5 py-2 text-left transition-colors",
                    isSelected
                      ? "border border-primary/20 bg-primary/10"
                      : "hover:bg-foreground/5",
                  )}
                  data-testid="transcript-find-popover-item"
                  key={hit.id}
                  onClick={() => setCurrent(index)}
                  type="button"
                >
                  <div className="mb-0.5 flex items-center justify-between gap-2">
                    <span
                      className={cn(
                        "rounded px-1.5 py-0.5 text-[10px] font-medium",
                        hit.role === "assistant"
                          ? isSelected
                            ? "bg-primary text-primary-foreground"
                            : "bg-primary/15 text-primary"
                          : "bg-muted text-muted-foreground",
                      )}
                    >
                      {roleLabel ||
                        (hit.loaded ? t("find.message") : t("find.history"))}
                    </span>
                    {ts ? (
                      <span
                        className={cn(
                          "text-[11px] tabular-nums",
                          isSelected
                            ? "font-medium text-primary"
                            : "text-muted-foreground",
                        )}
                      >
                        {ts}
                      </span>
                    ) : null}
                  </div>
                  <p className="truncate text-[12.5px] leading-5 text-muted-foreground">
                    {parts.before}
                    {parts.match ? (
                      <mark className="rounded-sm bg-primary/20 px-0.5 font-medium text-foreground">
                        {parts.match}
                      </mark>
                    ) : null}
                    {parts.after}
                  </p>
                </button>
              );
            })}
          </div>
        </section>
      ) : null}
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
          if (isHotkeyCaptureActive() || isComposing(event)) {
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
  channelId,
  onLoadMessageWindow,
}: {
  items: readonly Row[];
  virtual?: boolean;
  virtualIds: readonly string[];
  handleRef: RefObject<VirtualizerHandle | null>;
  viewportRef: RefObject<HTMLElement | null>;
  layerRef: { current: TranscriptDataLayer<Row> | null };
  textOf: (row: Row) => string | null;
  onRequestAllHistory?: () => void;
  channelId?: string;
  onLoadMessageWindow?: (messageId: string) => Promise<boolean>;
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
    const detail = (
      event as CustomEvent<{ messageId?: string; channelId?: string }>
    ).detail;
    const id = detail?.messageId;
    if (detail?.channelId && channelId && detail.channelId !== channelId) {
      return;
    }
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
      channelId={channelId}
      dataLayer={dataLayer}
      leaving={!findOpen}
      onClose={() => setFindOpen(false)}
      onLoadMessageWindow={onLoadMessageWindow}
      textOf={textOf}
      viewportRef={viewportRef}
    />
  ) : null;
}

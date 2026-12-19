import {
  Component,
  type CSSProperties,
  createContext,
  memo,
  type ReactNode,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { useElementEvent, useExternalConnection, useTimeout } from "@/hooks";
import {
  flushForegroundThread,
  setThreadVisibility,
} from "@/lib/chat/stream-flush";
import { settleCatchUpFades } from "@/lib/chat/word-fade";
import {
  createKeptVisibility,
  KeptVisibilityContext,
  KeptVisibleContext,
} from "@/lib/kept-visible";

class PreCommitHideSnapshot extends Component<{
  visible: boolean;
  onBeforeHide: () => void;
  children: ReactNode;
}> {
  getSnapshotBeforeUpdate(prevProps: {
    visible: boolean;
    onBeforeHide: () => void;
    children: ReactNode;
  }) {
    if (prevProps.visible && !this.props.visible) {
      this.props.onBeforeHide();
    }
    return null;
  }

  componentDidUpdate() {
    // React requires componentDidUpdate alongside getSnapshotBeforeUpdate.
  }

  render() {
    return this.props.children;
  }
}

/** 藏着的聊天留多久（之后卸载，回来走正常的打开：先画上次的样子，再接入）。按每一段分别计时。 */
export const KEPT_TTL_MS = 10 * 60_000;

/**
 * 最多同时留几段聊天（DESIGN.md §98.6，卡顿修复 P1-3）：A→B→A 切回最近看过的对话不再整页重挂、重新解析 markdown。
 * 超过就放掉最久没看的那段。
 */
export const KEPT_MAX = 4;

/**
 * 藏着的那几段合计最多留多少个 DOM 元素（藏起来那一刻数一次）。超了从最久没看的开始放，大会话因此会被提前放掉；
 * 看得见的那段不算、也永远不放。长对话虚拟化（P3-3）落地后每段元素数会降下来，同样的预算能留满 `KEPT_MAX` 段。
 */
export const KEPT_NODE_BUDGET = 24_000;

/**
 * 藏起来之后多久内「滚动位置钉住」（DESIGN.md §98.5）：离开那一刻浏览器会把藏着的滚动容器挪几十像素
 * （Chrome，1280 宽第一次去设置：设置页挂载时的强制布局，−68px，没有任何脚本改 scrollTop），回聊天位置就对不上。
 * 这段时间里藏着的容器一收到 scroll 就还原成离开前的位置；之后放开（藏着时贴底的回答照常往下走，§35 / §94）。
 */
export const KEPT_SCROLL_HOLD_MS = 1500;

export type KeptState = {
  /** 地址正停在留着的这一页上（或 `idleVisible`）。 */
  visible: boolean;
  /** 每次从藏着变回看得见时加一。 */
  epoch: number;
};

/**
 * 留着的一段自己的信息（给页面里的东西用，比如 P3-3 的虚拟列表）：
 * - `slotKey`：这一段的身份（`keyOf` 的结果），可以拿来给高度缓存之类分桶；
 * - `onEvict`：这段被 LRU / TTL / 预算放掉时回调（卸载之前），用来清掉按段存的缓存；
 * - `registerScroll`：页面自己接管滚动的保存 / 还原（虚拟列表用 `scrollToIndex` 而不是 scrollTop）。
 *   藏起来那一刻调 `save()`，变回看得见那一刻（同一次提交、绘制前）调 `restore(saved)`。注册了就不再按 DOM 还原这段。
 */
export type KeptScrollHandler<S = unknown> = {
  save: () => S;
  restore: (saved: S) => void;
};
export type KeptSlot = {
  slotKey: string;
  onEvict: (cb: () => void) => () => void;
  registerScroll: (handler: KeptScrollHandler) => () => void;
  /**
   * Registers an active stream `threadId` owned by this kept page when
   * `slotKey` (e.g. `channelId`) differs from `threadId`. Ref-counted so
   * thread switches and unmount cleanly restore visibility.
   */
  registerThreadId: (threadId: string) => () => void;
};
const KeptSlotContext = createContext<KeptSlot | null>(null);
/** 在 `KeepAliveStage` 留着的一页里读这一段的信息；不在里面时是 `null`。 */
export function useKeptSlot(): KeptSlot | null {
  return useContext(KeptSlotContext);
}

type Entry<T> = {
  id: number;
  key: string;
  value: T;
  nodes: number;
};

/** 隐藏态保活页的轻量节点权重估算：避免同步全树 `getElementsByTagName("*")` 扫描。 */
function estimateKeptNodeWeight(el: HTMLElement): number {
  const mountedMessages = el.querySelectorAll("[data-message-id]").length;
  if (mountedMessages > 0) {
    return 200 + mountedMessages * 40;
  }
  return Math.max(1, el.childElementCount * 16);
}

function trimToNodeBudget<T>(
  list: Entry<T>[],
  shown: boolean,
  nodeBudget: number,
): Entry<T>[] {
  let totalNodes = 0;
  for (let i = 0; i < list.length; i++) {
    if (!(i === 0 && shown)) totalNodes += list[i].nodes;
  }
  if (totalNodes <= nodeBudget) return list;
  const keep = list.slice();
  for (let i = keep.length - 1; i >= 0 && totalNodes > nodeBudget; i--) {
    if (i === 0 && shown) break;
    totalNodes -= keep[i].nodes;
    keep.splice(i, 1);
  }
  return keep.length < list.length ? keep : list;
}

let nextEntryId = 1;
const evictListeners = new Set<(keys: ReadonlySet<string>) => void>();

/** 立即驱逐任意匹配 key 的保活页面（如删 Bot 时逐出对应频道的 `kept-page`）。 */
export function evictKeptKeys(keys: readonly string[]) {
  if (keys.length === 0) return;
  const target = new Set(keys);
  for (const listener of evictListeners) listener(target);
}

/**
 * 主区里「留着的几段聊天（LRU）+ 当前路由」（DESIGN.md §98、§98.6）。
 *
 * - `address` 不为 null（地址正是某一段，比如 `/channel/:id`）：那段看得见，路由那一层不占位置。换一段对话时，
 *   原来那段不卸载，只是藏起来；最多留 `max` 段（按最近看过排序），多了放掉最久没看的。
 * - `address` 为 null（别的页面）：路由那一层盖在上面（`absolute inset-0`），留着的都藏在下面。
 * - 藏着的那段：`content-visibility: hidden`（跳过样式 / 布局 / 绘制，保留 DOM 和状态）+ `inert` + `aria-hidden`，
 *   宽高冻在离开时的样子、绝对定位叠在下面不占位。React 这边用 `memo` 挡住外壳的重渲（藏着不跟着重画），
 *   轮询和画面靠 `KeptVisibleContext=false` 停；**不用 `<Activity mode="hidden">`**——它会拆掉藏着那段的 effect，
 *   流式回答的订阅、收件箱、交付也跟着断（§98.3 要求它们不停），切回来还要重新接入、回放。
 * - 每段藏够 `ttlMs` 就放掉；藏着的合计元素数超过 `nodeBudget` 也从最久没看的开始放（大会话先走）。
 * - `idleVisible`：地址不是聊天，但正在跳过去（`/` → 最近的对话），最近看的那段先露着，不空一下。
 *
 * 同一段（`keyOf` 相同，没给就按 `same`）地址里的其他部分变了（比如 `?settings`）只更新那段，不重新挂载。
 * 路由那一层永远是同一个元素、只换样式，路由内容不会因为留没留着而重新挂载。
 */
export function KeepAliveStage<T>({
  address,
  idleVisible = false,
  evicted,
  same,
  keyOf,
  renderKept,
  ttlMs = KEPT_TTL_MS,
  switching = false,
  max = KEPT_MAX,
  nodeBudget = KEPT_NODE_BUDGET,
  children,
}: {
  address: T | null;
  /** 布尔，或按留着的那页判断（`/` 正跳向的正是它时才露着）。 */
  idleVisible?: boolean | ((kept: T) => boolean);
  /** 立即逐出已失效页面（例如刚删除的频道）。 */
  evicted?: (kept: T) => boolean;
  same: (a: T, b: T) => boolean;
  /** 一段的身份。地址变了但 key 相同 → 同一段（更新，不重挂）。没给时用 `same` 判断，一个地址一段。 */
  keyOf?: (a: T) => string;
  renderKept: (kept: T, state: KeptState) => ReactNode;
  /** 数字，或按留着的那页定（草稿对话去新话题页时不留：`0`）。 */
  ttlMs?: number | ((kept: T) => number);
  /** 正在换到另一段对话（新的一页还在延后渲染）：旧的一页半透明留着，不留白（FIX-PLAN F0）。 */
  switching?: boolean;
  max?: number;
  nodeBudget?: number;
  children: ReactNode;
}) {
  // entries[0] 是最近看过的。
  const [entries, setEntries] = useState<Entry<T>[]>(() =>
    address === null || evicted?.(address) ? [] : [makeEntry(address, keyOf)],
  );
  useExternalConnection("keep-alive-evict", () => {
    const onEvict = (keys: ReadonlySet<string>) => {
      setEntries((list) => {
        const next = list.filter((e) => !keys.has(e.key));
        return next.length === list.length ? list : next;
      });
    };
    evictListeners.add(onEvict);
    return () => {
      evictListeners.delete(onEvict);
    };
  });
  const headIdle = (e: Entry<T>) =>
    typeof idleVisible === "function" ? idleVisible(e.value) : idleVisible;

  const filteredEntries = evicted
    ? entries.filter((e) => !evicted(e.value))
    : entries;
  let nextEntries =
    filteredEntries.length === entries.length ? entries : filteredEntries;
  const activeAddress =
    address !== null && !evicted?.(address) ? address : null;

  if (activeAddress !== null) {
    const index = nextEntries.findIndex((e) =>
      keyOf ? e.key === keyOf(activeAddress) : same(e.value, activeAddress),
    );
    const front = nextEntries[0];
    // 同 key 切入且地址参数未变（含从设置页回到原对话）不再触发渲染期同步 setEntries。
    if (index !== 0 || !front || !same(front.value, activeAddress)) {
      nextEntries = touch(nextEntries, index, activeAddress, keyOf, max);
    }
  }

  const head = nextEntries[0] ?? null;
  const idle = address === null && head !== null && headIdle(head);
  const shown = activeAddress !== null || idle;

  // 元素预算：藏起来后在空闲期异步估算节点权重；藏着的合计超了，从最久没看的开始放。
  nextEntries = trimToNodeBudget(nextEntries, shown, nodeBudget);
  if (nextEntries !== entries) setEntries(nextEntries);

  // 用独立 Ref 记录每段进入隐藏态的时间戳，避免离开/回到同一对话时在渲染期多余调用 setEntries。
  const hiddenSinceRef = useRef(new Map<number, number>());
  const renderNow = Date.now();
  const visibleEntryId = shown && head ? head.id : null;
  useLayoutEffect(() => {
    const map = hiddenSinceRef.current;
    const activeIds = new Set<number>();
    for (let i = 0; i < nextEntries.length; i++) {
      const id = nextEntries[i].id;
      activeIds.add(id);
      if (id === visibleEntryId) {
        map.delete(id);
      } else if (!map.has(id)) {
        map.set(id, renderNow);
      }
    }
    for (const id of map.keys()) {
      if (!activeIds.has(id)) map.delete(id);
    }
  });

  // TTL：到点放掉藏着的那几段（每段自己计时）。
  const getTtl = (e: Entry<T>) =>
    typeof ttlMs === "function" ? ttlMs(e.value) : ttlMs;
  let nextDue: number | null = null;
  for (let i = 0; i < nextEntries.length; i++) {
    if (i === 0 && shown) continue;
    const entry = nextEntries[i];
    const hiddenAt = hiddenSinceRef.current.get(entry.id) ?? renderNow;
    const due = hiddenAt + getTtl(entry);
    if (nextDue === null || due < nextDue) nextDue = due;
  }
  useTimeout(
    () => {
      const now = Date.now();
      setEntries((list) => {
        const filtered = list.filter((e, i) => {
          if (i === 0 && shown) return true;
          const hiddenAt = hiddenSinceRef.current.get(e.id);
          if (hiddenAt === undefined) return true;
          return hiddenAt + getTtl(e) > now;
        });
        return filtered.length === list.length ? list : filtered;
      });
    },
    nextDue === null ? null : Math.max(0, nextDue - renderNow),
    nextDue,
  );

  const shownRef = useRef(shown);
  shownRef.current = shown;
  const nodeBudgetRef = useRef(nodeBudget);
  nodeBudgetRef.current = nodeBudget;
  const report = useRef((id: number, nodes: number) => {
    setEntries((list) => {
      const at = list.findIndex((e) => e.id === id);
      if (at < 0 || list[at].nodes === nodes) return list;
      const next = list.slice();
      next[at] = { ...list[at], nodes };
      return trimToNodeBudget(next, shownRef.current, nodeBudgetRef.current);
    });
  });

  const renderRef = useRef(renderKept);
  renderRef.current = renderKept;

  return (
    <div
      className="keep-stage relative flex min-h-0 min-w-0 flex-1 flex-col"
      data-kept-visible={shown && head ? "true" : "false"}
    >
      {nextEntries.map((e, i) => (
        <KeptSlotView
          entryId={e.id}
          key={e.id}
          render={renderRef}
          report={report}
          slotKey={e.key}
          switching={i === 0 && shown && switching}
          value={e.value}
          visible={i === 0 && shown}
        />
      ))}
      <div
        className={
          shown
            ? "route-layer contents"
            : "route-layer absolute inset-0 z-1 flex min-h-0 min-w-0 flex-col"
        }
        data-testid="route-layer"
      >
        {children}
      </div>
    </div>
  );
}

function makeEntry<T>(value: T, keyOf?: (a: T) => string): Entry<T> {
  const id = nextEntryId++;
  return {
    id,
    key: keyOf ? keyOf(value) : `kept-${id}`,
    value,
    nodes: 0,
  };
}

/** 把 `address` 那段移到最前面（没有就新建）；超过 `max` 放掉最后面的。 */
function touch<T>(
  list: Entry<T>[],
  index: number,
  address: T,
  keyOf: ((a: T) => string) | undefined,
  max: number,
): Entry<T>[] {
  const front: Entry<T> =
    index >= 0
      ? { ...list[index], value: address }
      : makeEntry(address, keyOf);
  const rest = list.filter((_, i) => i !== index);
  return [front, ...rest].slice(0, Math.max(1, max));
}

type SlotProps<T> = {
  entryId: number;
  slotKey: string;
  value: T;
  visible: boolean;
  switching?: boolean;
  render: { current: (kept: T, state: KeptState) => ReactNode };
  report: { current: (id: number, nodes: number) => void };
};

/**
 * 一段留着的聊天。藏着时外壳重渲不会传进来（`memo`：值和可见性都没变就跳过），看得见时照常跟着外壳画。
 */
const KeptSlotView = memo(
  KeptSlotInner,
  (a, b) =>
    !b.visible && !a.visible && a.value === b.value && a.slotKey === b.slotKey,
) as <T>(p: SlotProps<T>) => ReactNode;

function KeptSlotInner<T>({
  entryId,
  slotKey,
  value,
  visible,
  switching = false,
  render,
  report,
}: SlotProps<T>) {
  const [epoch, setEpoch] = useState(0);
  const [wasVisible, setWasVisible] = useState(visible);
  if (visible !== wasVisible) {
    setWasVisible(visible);
    if (visible) setEpoch((n) => n + 1);
  }

  // 不让读的组件重画的那份「看不看得见」（`useKeptVisibility`）：同一个对象，提交后改值、通知订阅者。
  const [visibility] = useState(() => createKeptVisibility(visible));

  // 给页面里用的这一段的信息（P3-3 接口）。
  const evictCbs = useRef(new Set<() => void>());
  const scrollHandlers = useRef(new Set<KeptScrollHandler>());
  const threadRefCounts = useRef(new Map<string, number>());
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const [slot] = useState<KeptSlot>(() => ({
    slotKey,
    onEvict: (cb) => {
      evictCbs.current.add(cb);
      return () => evictCbs.current.delete(cb);
    },
    registerScroll: (handler) => {
      scrollHandlers.current.add(handler);
      return () => scrollHandlers.current.delete(handler);
    },
    registerThreadId: (threadId) => {
      if (!threadId) return () => {};
      const counts = threadRefCounts.current;
      const prev = counts.get(threadId) ?? 0;
      counts.set(threadId, prev + 1);
      if (prev === 0) {
        setThreadVisibility(threadId, visibleRef.current);
      }
      let removed = false;
      return () => {
        if (removed) return;
        removed = true;
        const current = counts.get(threadId) ?? 0;
        if (current <= 1) {
          counts.delete(threadId);
          setThreadVisibility(threadId, true);
        } else {
          counts.set(threadId, current - 1);
        }
      };
    },
  }));
  useExternalConnection(true, () => () => {
    for (const cb of evictCbs.current) cb();
  });

  // 看得见时一直记着尺寸；藏起来那一刻（同一次提交、新页面画出来之前）用记下的尺寸冻住。
  // 尺寸只从 ResizeObserver 拿（浏览器排完版后给，开始观察时也会先给一次）：以前变回看得见的那次提交里
  // 当场 getBoundingClientRect，关设置时逼浏览器在提交中途把整段对话排一遍版（4× 降速 60ms+，§41 ④）。
  const box = useRef<HTMLDivElement>(null);
  const size = useRef<{ width: number; height: number } | null>(null);
  useExternalConnection(visible, () => {
    const el = box.current;
    if (!el) return;
    const remember = (width: number, height: number) => {
      if (width > 0 && height > 0) size.current = { width, height };
    };
    if (typeof ResizeObserver === "undefined") {
      const rect = el.getBoundingClientRect();
      remember(rect.width, rect.height);
      return;
    }
    const observer = new ResizeObserver((entries) => {
      const entry = entries[entries.length - 1];
      const border = entry?.borderBoxSize?.[0];
      if (border) remember(border.inlineSize, border.blockSize);
      else {
        const rect = el.getBoundingClientRect();
        remember(rect.width, rect.height);
      }
    });
    observer.observe(el);
    return () => observer.disconnect();
  });

  // 看得见时记着每个滚动容器最后的位置；藏起来后 KEPT_SCROLL_HOLD_MS 内被挪了就还原（§98.5）。
  // 滚动事件里只记「哪个容器滚过」，不读 scrollTop——capture 阶段每个滚动事件读一次会强制同步布局
  // （4x 降速长会话滚动 79 次 / 313ms，FIX-PLAN 4a）。位置只有藏起来那一刻才用得上，就在那一刻一次读完。
  const tops = useRef(new WeakMap<Element, number>());
  const pinned = useRef(new WeakSet<Element>());
  const scrollers = useRef(new Set<Element>());
  useElementEvent(
    box,
    "scroll",
    visible
      ? (event) => {
          const el = box.current;
          const target = event.target;
          if (el && target instanceof Element && el.contains(target)) {
            scrollers.current.add(target);
          }
        }
      : null,
    { capture: true, passive: true },
  );

  // 藏起来前（React getSnapshotBeforeUpdate，提交 content-visibility 与新路由 DOM 之前）：
  // 仅零强排地读取 save()/scrollers 滚动位置；节点权重估算移交浏览器空闲期异步采样，避免阻塞切页帧。
  const savedScroll = useRef(new Map<KeptScrollHandler, unknown>());
  const snapshotBeforeHide = () => {
    const el = box.current;
    if (!el) return;
    savedScroll.current.clear();
    for (const h of scrollHandlers.current)
      savedScroll.current.set(h, h.save());
    for (const s of scrollers.current) {
      if (!el.contains(s)) continue;
      if (
        scrollHandlers.current.size > 0 &&
        s.matches?.('[data-slot="message-scroller-viewport"]')
      ) {
        continue;
      }
      tops.current.set(s, s.scrollTop);
      if (
        s.scrollHeight > 0 &&
        s.scrollHeight - s.scrollTop - s.clientHeight <= 2
      )
        pinned.current.add(s);
      else pinned.current.delete(s);
    }
  };
  useExternalConnection(
    visible ? false : `sample-nodes:${entryId}`,
    () => {
      const sample = () => {
        const el = box.current;
        if (!el?.isConnected) return;
        report.current(entryId, estimateKeptNodeWeight(el));
      };
      if (typeof window.requestIdleCallback === "function") {
        const idleId = window.requestIdleCallback(sample, { timeout: 500 });
        return () => window.cancelIdleCallback(idleId);
      }
      const timerId = window.setTimeout(sample, 0);
      return () => window.clearTimeout(timerId);
    },
  );
  const firstVisibilitySync = useRef(true);
  const cancelCatchUpRef = useRef<(() => void) | null>(null);
  useLayoutEffect(() => {
    const el = box.current;
    const isFirst = firstVisibilitySync.current;
    firstVisibilitySync.current = false;
    visibility.set(visible);
    if (!visible) {
      cancelCatchUpRef.current?.();
      cancelCatchUpRef.current = null;
    }
    const threadIds = new Set<string>();
    if (slotKey) threadIds.add(slotKey);
    for (const tid of threadRefCounts.current.keys()) threadIds.add(tid);
    for (const tid of threadIds) {
      setThreadVisibility(tid, visible);
    }
    if (!el || !visible || isFirst) return;
    // Tab-return 3-step sequence (strict order, before paint):
    // 1. Drain queued foreground deltas immediately (useSmoothText snaps cut = target.length).
    for (const tid of threadIds) {
      flushForegroundThread(tid);
    }
    // 2. Stamp existing + imminent catch-up word-fade nodes on scoped container (never document.body).
    cancelCatchUpRef.current?.();
    cancelCatchUpRef.current = settleCatchUpFades(el);
    // 3. Notify scoped listeners (e.g. M5 SettleAtEnd) to snap offset = 0.
    el.dispatchEvent(new CustomEvent("chisabot:tab-return", { bubbles: false }));
  }, [slotKey, visible, visibility]);

  useLayoutEffect(() => {
    return () => {
      cancelCatchUpRef.current?.();
      cancelCatchUpRef.current = null;
      // Restore default visibility on unmount without wiping active background streams.
      const threadIds = new Set<string>();
      if (slotKey) threadIds.add(slotKey);
      for (const tid of threadRefCounts.current.keys()) threadIds.add(tid);
      for (const tid of threadIds) {
        setThreadVisibility(tid, true);
      }
    };
  }, [slotKey]);

  const firstLayout = useRef(true);
  useLayoutEffect(() => {
    const el = box.current;
    const first = firstLayout.current;
    firstLayout.current = false;
    if (!el || !visible || first) return;
    // 变回看得见（绘制前）：页面自己接管的交给它；同页内未被 SettleAtEnd 接管的其余通用滚动容器照常还原。
    if (scrollHandlers.current.size > 0) {
      for (const [h, saved] of savedScroll.current)
        if (scrollHandlers.current.has(h)) h.restore(saved);
    }
    for (const s of scrollers.current) {
      if (!s.isConnected) continue;
      if (
        scrollHandlers.current.size > 0 &&
        s.matches?.('[data-slot="message-scroller-viewport"]')
      ) {
        continue;
      }
      if (pinned.current.has(s)) s.scrollTop = s.scrollHeight;
      else {
        const saved = tops.current.get(s);
        if (saved !== undefined && Math.abs(s.scrollTop - saved) >= 1)
          s.scrollTop = saved;
      }
    }
  }, [visible]);

  useLayoutEffect(() => {
    const el = box.current;
    if (!el || visible) return;
    const hold = (event: Event) => {
      const target = event.target;
      if (!(target instanceof Element) || !el.contains(target)) return;
      const saved = tops.current.get(target);
      if (saved !== undefined && Math.abs(target.scrollTop - saved) >= 1)
        target.scrollTop = saved;
    };
    el.addEventListener("scroll", hold, { capture: true, passive: true });
    const timer = window.setTimeout(
      () => el.removeEventListener("scroll", hold, { capture: true }),
      KEPT_SCROLL_HOLD_MS,
    );
    return () => {
      window.clearTimeout(timer);
      el.removeEventListener("scroll", hold, { capture: true });
    };
  }, [visible]);

  const frozen = visible ? null : size.current;
  const keptStyle: CSSProperties | undefined = visible
    ? undefined
    : {
        visibility: "hidden",
        contentVisibility: "hidden",
        overflowAnchor: "none",
        pointerEvents: "none",
        position: "absolute",
        top: 0,
        left: 0,
        ...(frozen
          ? { flex: "none", width: frozen.width, height: frozen.height }
          : { width: "100%", height: "100%" }),
      };

  return (
    <div
      aria-hidden={visible ? undefined : true}
      className="kept-chat flex min-h-0 min-w-0 flex-1 flex-col"
      data-kept-key={slotKey}
      data-switching={visible && switching ? "true" : undefined}
      data-testid="kept-page"
      data-visible={visible ? "true" : "false"}
      inert={!visible || switching}
      ref={box}
      style={keptStyle}
    >
      <PreCommitHideSnapshot onBeforeHide={snapshotBeforeHide} visible={visible}>
        <KeptSlotContext value={slot}>
          <KeptVisibleContext value={visible}>
            <KeptVisibilityContext value={visibility}>
              {render.current(value, { visible, epoch })}
            </KeptVisibilityContext>
          </KeptVisibleContext>
        </KeptSlotContext>
      </PreCommitHideSnapshot>
    </div>
  );
}

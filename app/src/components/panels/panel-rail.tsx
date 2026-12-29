import {
  IconActivity,
  IconArrowLeft,
  IconBrowser,
  IconChecklist,
  IconLayoutGrid,
  IconLayoutSidebarRight,
  IconPlus,
  IconRefresh,
} from "@tabler/icons-react";
import { useQuery } from "@tanstack/react-query";
import { useParams } from "@tanstack/react-router";
import {
  memo,
  type AnimationEvent as ReactAnimationEvent,
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { COMPOSER_INSET_REQUEST_EVENT } from "@/components/channels/composer/dock-geometry";
import { isFollowSpringGliding } from "@/components/channels/transcript/settle-at-end";
import { ScopedErrorBoundary } from "@/components/crash-recovery-card";
import { useStageActionsSlot } from "@/components/layout/stage-actions-slot";
import { ToggleTip } from "@/components/layout/toggle-tip";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { lazyPart } from "@/components/ui/lazy-part";
import { GlassTabs } from "@/components/ui/liquid-glass";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetTitle,
} from "@/components/ui/sheet";
import { Skeleton } from "@/components/ui/skeleton";
import { ErrorCard } from "@/components/ui/skyglass";
import {
  useDeferWhileResizing,
  useExternalConnection,
  useTimeout,
  useWindowEvent,
} from "@/hooks";
import { useBotActivity } from "@/lib/agents/bot-activity";
import { useCurrentBotChat } from "@/lib/agents/bot-chat-context";
import { agentListQueryOptions } from "@/lib/agents/queries";
import {
  isFollowSpringReducedMotion,
  roundFollowDevicePx,
} from "@/lib/chat/follow-spring";
import { dispatchComposerPrefill } from "@/lib/chat/quote-event";
import { currentDraftFileAccount, setBotUi } from "@/lib/chat/ui-memory";
import { desktopWindow } from "@/lib/desktop-window";
import { matchesHotkey } from "@/lib/hotkeys/hotkeys";
import { type MessageKey, t, useT } from "@/lib/i18n";
import { KeptVisibleContext, useKeptVisible } from "@/lib/kept-visible";
import {
  lastHistoryEventWasPop,
  type OverlayCloseReason,
  overlayHistoryMode,
  useBackDismiss,
} from "@/lib/overlay-back";
import { usePanelBot } from "@/lib/panels/active-bot";
import { usePersonalPanels } from "@/lib/panels/personal-panels";
import {
  openPanelSheet,
  PANEL_RAIL_HOTKEY,
  PANEL_RAIL_HOTKEY_LABEL,
  panelSheetOpenSource,
  type RailSection,
  setPanelRailOpen,
  setPanelSheetOpen,
  setPinnedPanel,
  setRailSection,
  showRailFor,
  togglePanelRail,
  usePanelRailOpen,
  usePanelSheetOpen,
  usePinnedPanel,
  useRailSection,
  useWideForRail,
} from "@/lib/panels/rail-open";
import { closeRailSheet } from "@/lib/panels/rail-sheet-close";
import {
  readStoredPreference,
  writeStoredPreference,
} from "@/lib/preference-storage";
import { cn } from "@/lib/utils";
import { ActivityOutlet } from "./activity-outlet";
import { useLivePanels } from "./live-panels-query";
import type { PersonalPanelsProps } from "./personal-panels";
import {
  RailTasksActiveContext,
  RailTasksSummaryContext,
  useRailTasksSummary,
} from "./rail-tasks-summary";

const WIDTH_KEY = "chisabot-panel-rail-width";
const MIN_WIDTH = 240;
const MAX_WIDTH = 600;
const DEFAULT_WIDTH = 256;
/** 方案 A 连体窗格：常驻右栏无外圈浮动留边，卡片宽度即栏宽。 */
const CARD_INSET = 0;
const PANEL_CARD_CLASS =
  "glass-card glass-rail-inner rail-card flex h-full min-h-0 flex-col";

/** Transcript width-change reflow glide time constant (ms), matching MonoCode reflow_motion.rs. */
export const REFLOW_GLIDE_TAU_MS = 85;
/** Maximum absolute vertical offset (px) applied to any cell during width-change reflow glide. */
export const REFLOW_GLIDE_MAX_OFFSET_PX = 160;
/** Sub-pixel threshold (px) below which reflow glide clears inline transforms. */
export const REFLOW_GLIDE_EPSILON_PX = 0.25;
/** Velocity threshold (px/ms) paired with the position threshold for true settle. */
export const REFLOW_GLIDE_VELOCITY_EPSILON_PX_PER_MS =
  REFLOW_GLIDE_EPSILON_PX / REFLOW_GLIDE_TAU_MS;
const REFLOW_GLIDE_MAX_TARGETS = 64;

export type ReflowGlideState = {
  /** Current translateY offset (px). */
  offset: number;
  /** Current velocity (px/ms). */
  velocity: number;
};

/**
 * Advances a velocity-preserving exponential decay by `dtMs`:
 * `x(t) = (x0 + (v0 + x0/τ)·t)·e^(-t/τ)` with `t = dt/τ`.
 * When `v0 = -x0/τ` (a fresh glide from rest) this reduces exactly to the
 * original `x0·e^(-t/τ)`; when retargeted mid-flight it keeps the old velocity
 * and decelerates before reversing instead of resetting to zero.
 */
export function stepReflowGlide(
  state: ReflowGlideState,
  dtMs: number,
  tauMs = REFLOW_GLIDE_TAU_MS,
): ReflowGlideState {
  const safeTau =
    Number.isFinite(tauMs) && tauMs > 0 ? tauMs : REFLOW_GLIDE_TAU_MS;
  const safeDt = Number.isFinite(dtMs) && dtMs > 0 ? dtMs : 0;
  const x0 = Number.isFinite(state.offset) ? state.offset : 0;
  const v0 = Number.isFinite(state.velocity) ? state.velocity : 0;
  if (safeDt === 0) return { offset: x0, velocity: v0 };
  const t = safeDt / safeTau;
  const decay = Math.exp(-t);
  const c = v0 + x0 / safeTau;
  return {
    offset: (x0 + c * safeDt) * decay,
    velocity: (v0 - c * t) * decay,
  };
}

/** True only when both position and velocity are below threshold (no cut-off at first zero crossing). */
export function reflowGlideSettled(state: ReflowGlideState): boolean {
  return (
    Math.abs(state.offset) < REFLOW_GLIDE_EPSILON_PX &&
    Math.abs(state.velocity) < REFLOW_GLIDE_VELOCITY_EPSILON_PX_PER_MS
  );
}

/**
 * Collects top-level mounted transcript rows inside a viewport without double-selecting nested nodes.
 */
export function collectReflowGlideTargets(
  viewport: HTMLElement,
  maxNodes = REFLOW_GLIDE_MAX_TARGETS,
): HTMLElement[] {
  const candidates = viewport.querySelectorAll<HTMLElement>(
    '[data-virtual-cell], [data-slot="message-scroller-item"]',
  );
  const targets: HTMLElement[] = [];
  for (const el of candidates) {
    if (targets.length >= maxNodes) break;
    const parentMatch = el.parentElement?.closest(
      '[data-virtual-cell], [data-slot="message-scroller-item"]',
    );
    if (parentMatch && viewport.contains(parentMatch)) continue;
    targets.push(el);
  }
  return targets;
}

export type ReflowGlideControllerOptions = {
  reducedMotion?: () => boolean;
  isFollowGliding?: (viewport: HTMLElement) => boolean;
  dpr?: () => number;
  requestFrame?: (cb: FrameRequestCallback) => number;
  cancelFrame?: (id: number) => void;
};

/**
 * Strictly read-then-write batched GPU transcript reflow glide controller.
 * - Reads ALL `getBoundingClientRect().top` values before writing ANY `style.transform`.
 * - Fixed-width scrolling/resizes produce 0px glide.
 * - Suppressed when reduced-motion is active or when the bottom follow spring is actively gliding.
 */
export function createReflowGlideController(
  options: ReflowGlideControllerOptions = {},
) {
  const reducedMotion = options.reducedMotion ?? isFollowSpringReducedMotion;
  const isFollowGliding = options.isFollowGliding ?? isFollowSpringGliding;
  const getDpr =
    options.dpr ??
    (() =>
      typeof window !== "undefined" && Number.isFinite(window.devicePixelRatio)
        ? window.devicePixelRatio
        : 1);
  const reqFrame =
    options.requestFrame ??
    ((cb: FrameRequestCallback) => requestAnimationFrame(cb));
  const cancelFrame =
    options.cancelFrame ?? ((id: number) => cancelAnimationFrame(id));

  let lastWidth: number | null = null;
  let prevTops = new Map<HTMLElement, number>();
  const glides = new Map<HTMLElement, ReflowGlideState>();
  let rafId: number | null = null;
  let lastTickAt: number | null = null;

  const stopRaf = () => {
    if (rafId !== null) {
      cancelFrame(rafId);
      rafId = null;
    }
  };

  const clearTransforms = () => {
    stopRaf();
    lastTickAt = null;
    for (const el of glides.keys()) {
      if (el.style.transform) el.style.transform = "";
    }
    glides.clear();
  };

  const snapshot = (viewport: HTMLElement, width: number) => {
    const targets = collectReflowGlideTargets(viewport);
    // Phase 1 (read-only batch): capture untransformed layout tops.
    const nextTops = new Map<HTMLElement, number>();
    for (const el of targets) {
      const top = el.getBoundingClientRect().top;
      const active = glides.get(el)?.offset ?? 0;
      nextTops.set(el, top - active);
    }
    prevTops = nextTops;
    lastWidth = width;
  };

  const tick = (now: number) => {
    rafId = null;
    if (glides.size === 0) return;
    if (reducedMotion()) {
      clearTransforms();
      return;
    }
    const prevTick = lastTickAt !== null ? lastTickAt : now;
    const dtMs = Math.max(0, Math.min(100, now - prevTick));
    lastTickAt = now;
    const dpr = getDpr();
    // Write-only batch: decay transforms with zero layout reads.
    for (const [el, state] of glides) {
      if (!el.isConnected) {
        glides.delete(el);
        continue;
      }
      const next = stepReflowGlide(state, dtMs);
      if (reflowGlideSettled(next)) {
        if (el.style.transform) el.style.transform = "";
        glides.delete(el);
      } else {
        glides.set(el, next);
        el.style.transform = `translateY(${roundFollowDevicePx(next.offset, dpr)}px)`;
      }
    }
    if (glides.size > 0) {
      rafId = reqFrame(tick);
    }
  };

  const scheduleRaf = () => {
    if (rafId !== null || glides.size === 0) return;
    if (
      !options.requestFrame &&
      typeof requestAnimationFrame !== "function"
    ) {
      clearTransforms();
      return;
    }
    rafId = reqFrame(tick);
  };

  const onViewportMeasure = (
    viewport: HTMLElement,
    nextWidth: number,
    now = typeof performance !== "undefined" ? performance.now() : Date.now(),
  ): number => {
    if (reducedMotion() || isFollowGliding(viewport)) {
      clearTransforms();
      snapshot(viewport, nextWidth);
      return 0;
    }
    if (lastWidth === null) {
      snapshot(viewport, nextWidth);
      return 0;
    }
    if (Math.abs(nextWidth - lastWidth) < 0.5) {
      return 0;
    }

    const targets = collectReflowGlideTargets(viewport);
    // Phase 1: ALL layout reads before ANY style writes.
    const nextPrevTops = new Map<HTMLElement, number>();
    const writes: Array<{
      el: HTMLElement;
      delta: number;
      velocity: number;
    }> = [];
    for (const el of targets) {
      const rectTop = el.getBoundingClientRect().top;
      const activeState = glides.get(el);
      const active = activeState?.offset ?? 0;
      const nextLayoutTop = rectTop - active;
      const prevTop = prevTops.get(el);
      nextPrevTops.set(el, nextLayoutTop);
      if (prevTop === undefined) continue;
      const rawDelta = prevTop - nextLayoutTop + active;
      const clamped = Math.max(
        -REFLOW_GLIDE_MAX_OFFSET_PX,
        Math.min(REFLOW_GLIDE_MAX_OFFSET_PX, rawDelta),
      );
      if (Math.abs(clamped) >= REFLOW_GLIDE_EPSILON_PX) {
        // Keep the in-flight velocity on retarget; a fresh glide from rest keeps
        // the existing exponential ease-out (initial velocity -clamped / tau).
        const velocity = activeState
          ? activeState.velocity
          : -clamped / REFLOW_GLIDE_TAU_MS;
        writes.push({ el, delta: clamped, velocity });
      }
    }

    prevTops = nextPrevTops;
    lastWidth = nextWidth;
    if (writes.length === 0) {
      return 0;
    }

    // Phase 2: ALL style writes after ALL reads.
    const dpr = getDpr();
    for (const { el, delta, velocity } of writes) {
      glides.set(el, { offset: delta, velocity });
      el.style.transform = `translateY(${roundFollowDevicePx(delta, dpr)}px)`;
    }
    lastTickAt = now;
    scheduleRaf();
    return writes.length;
  };

  const reset = () => {
    clearTransforms();
    prevTops.clear();
    lastWidth = null;
    lastTickAt = null;
  };

  return {
    snapshot,
    onViewportMeasure,
    clearTransforms,
    reset,
    activeCount: () => glides.size,
  };
}

function resolveVisibleTranscriptViewport(): HTMLElement | null {
  if (typeof document === "undefined") return null;
  return (
    document.querySelector<HTMLElement>(
      '.kept-chat[data-visible="true"] [data-slot="message-scroller-viewport"]',
    ) ??
    document.querySelector<HTMLElement>('[data-slot="message-scroller-viewport"]')
  );
}

/**
 * Observes the active visible transcript viewport (0 observers on `.a-stage`)
 * to glide wrapped lines smoothly on sidebar/rail width changes.
 */
export function useTranscriptReflowGlide(enabled: boolean, resetKey = "") {
  const controllerRef = useRef<ReturnType<
    typeof createReflowGlideController
  > | null>(null);
  if (controllerRef.current === null) {
    controllerRef.current = createReflowGlideController();
  }
  const viewportRef = useRef<HTMLElement | null>(null);
  const bindViewportRef = useRef<(() => HTMLElement | null) | null>(null);

  useExternalConnection(enabled ? `reflow-glide:${resetKey}` : false, () => {
    const controller = controllerRef.current;
    if (!controller) return;
    controller.reset();
    let attached: HTMLElement | null = null;
    let ro: ResizeObserver | null = null;
    let scrollTimer: ReturnType<typeof setTimeout> | null = null;
    let lastKnownWidth = 0;

    const detachScroll = () => {
      if (scrollTimer !== null) {
        clearTimeout(scrollTimer);
        scrollTimer = null;
      }
      attached?.removeEventListener("scroll", onScroll);
    };

    const onScroll = () => {
      if (scrollTimer !== null) clearTimeout(scrollTimer);
      scrollTimer = setTimeout(() => {
        scrollTimer = null;
        if (!attached?.isConnected || lastKnownWidth <= 0) return;
        if (controller.activeCount() === 0) {
          controller.snapshot(attached, lastKnownWidth);
        }
      }, 120);
    };

    const bindViewport = () => {
      const next = resolveVisibleTranscriptViewport();
      if (next === attached) return next;
      detachScroll();
      ro?.disconnect();
      controller.reset();
      attached = next;
      viewportRef.current = next;
      lastKnownWidth = 0;
      if (!next) return null;
      if (next.clientWidth > 0) {
        lastKnownWidth = next.clientWidth;
        controller.snapshot(next, next.clientWidth);
      }
      if (typeof ResizeObserver === "function") {
        ro = new ResizeObserver((entries) => {
          const entry = entries[entries.length - 1];
          const w =
            entry?.contentRect?.width ??
            entry?.borderBoxSize?.[0]?.inlineSize ??
            0;
          if (w <= 0) return;
          lastKnownWidth = w;
          controller.onViewportMeasure(next, w);
        });
        ro.observe(next);
      }
      next.addEventListener("scroll", onScroll, { passive: true });
      return next;
    };

    const onInsetRequest = () => {
      bindViewport();
    };

    bindViewportRef.current = bindViewport;
    bindViewport();
    if (typeof document !== "undefined") {
      document.addEventListener(
        COMPOSER_INSET_REQUEST_EVENT,
        onInsetRequest,
        true,
      );
    }

    return () => {
      if (typeof document !== "undefined") {
        document.removeEventListener(
          COMPOSER_INSET_REQUEST_EVENT,
          onInsetRequest,
          true,
        );
      }
      bindViewportRef.current = null;
      detachScroll();
      ro?.disconnect();
      controller.reset();
      viewportRef.current = null;
    };
  });

  return useCallback(() => {
    const vp =
      bindViewportRef.current?.() ??
      viewportRef.current ??
      resolveVisibleTranscriptViewport();
    const controller = controllerRef.current;
    if (!vp || !controller) return;
    viewportRef.current = vp;
    const width = vp.clientWidth;
    if (width > 0) controller.snapshot(vp, width);
  }, []);
}

export type PanelPreset = {
  label: string;
  prompt: string;
};

/** 右栏「新建面板」中的推荐预设，支持按页轮换。 */
const PANEL_PRESET_KEYS: readonly {
  label: MessageKey;
  prompt: MessageKey;
}[] = [
  {
    label: "panelRail.preset.morningBrief.label",
    prompt: "panelRail.preset.morningBrief.prompt",
  },
  {
    label: "panelRail.preset.btcGold.label",
    prompt: "panelRail.preset.btcGold.prompt",
  },
  {
    label: "panelRail.preset.weatherRates.label",
    prompt: "panelRail.preset.weatherRates.prompt",
  },
  {
    label: "panelRail.preset.serverStatus.label",
    prompt: "panelRail.preset.serverStatus.prompt",
  },
  {
    label: "panelRail.preset.techNews.label",
    prompt: "panelRail.preset.techNews.prompt",
  },
  {
    label: "panelRail.preset.githubActivity.label",
    prompt: "panelRail.preset.githubActivity.prompt",
  },
  {
    label: "panelRail.preset.countdown.label",
    prompt: "panelRail.preset.countdown.prompt",
  },
  {
    label: "panelRail.preset.mailDigest.label",
    prompt: "panelRail.preset.mailDigest.prompt",
  },
  {
    label: "panelRail.preset.usStocks.label",
    prompt: "panelRail.preset.usStocks.prompt",
  },
];

export function panelPresetBatch(
  batchIndex: number,
  pageSize = 3,
  translate: (key: MessageKey) => string = t,
): PanelPreset[] {
  const total = PANEL_PRESET_KEYS.length;
  if (total === 0 || pageSize <= 0) return [];
  const batches = Math.ceil(total / pageSize);
  const normalized = ((batchIndex % batches) + batches) % batches;
  const start = normalized * pageSize;
  return PANEL_PRESET_KEYS.slice(start, start + pageSize).map(
    ({ label, prompt }) => ({
      label: translate(label),
      prompt: translate(prompt),
    }),
  );
}

function clampRailWidth(raw: number): number | null {
  if (!Number.isFinite(raw) || raw <= 0) return null;
  return Math.round(Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, raw)));
}

function storedWidth() {
  const raw = Number(readStoredPreference(WIDTH_KEY));
  return clampRailWidth(raw) ?? DEFAULT_WIDTH;
}

/**
 * The right-hand column: the current Bot's live panels (and its computer). Resizable from its left
 * edge; the width is kept in localStorage.
 */
export function PanelRail({ className }: { className?: string }) {
  const t = useT();
  const [width, setWidth] = useState(storedWidth);
  const [dragging, setDragging] = useState(false);
  const open = usePanelRailOpen();
  const start = useRef<{ x: number; width: number } | null>(null);
  const railRef = useRef<HTMLElement | null>(null);
  const cardRef = useRef<HTMLElement | null>(null);
  /** 拖动期真正生效的宽度：指针事件只改它和 rAF 合批的 DOM，不动 state（见下）。 */
  const liveWidth = useRef(width);
  const pendingWidthRef = useRef<number | null>(null);
  const widthRafRef = useRef<number | null>(null);
  const activeChannelId = useParams({
    strict: false,
    select: (params) => (params as { channelId?: string }).channelId ?? "",
  });
  const wide = useWideForRail();
  const wideBodyReady = useDeferWhileResizing(wide);
  const sheetOpen = usePanelSheetOpen();
  const onScreen = useKeptVisible();
  const snapshotReflowGlide = useTranscriptReflowGlide(
    wide && onScreen,
    activeChannelId,
  );

  const commitWidthDom = useCallback((next: number) => {
    if (railRef.current) railRef.current.style.width = `${next}px`;
    if (cardRef.current) cardRef.current.style.width = `${next - CARD_INSET}px`;
  }, []);

  const cancelPendingWidthRaf = useCallback(() => {
    if (
      widthRafRef.current !== null &&
      typeof cancelAnimationFrame === "function"
    ) {
      cancelAnimationFrame(widthRafRef.current);
    }
    widthRafRef.current = null;
  }, []);

  const flushWidthDom = useCallback(() => {
    cancelPendingWidthRaf();
    if (pendingWidthRef.current !== null) {
      const next = pendingWidthRef.current;
      pendingWidthRef.current = null;
      commitWidthDom(next);
    }
  }, [cancelPendingWidthRaf, commitWidthDom]);

  useLayoutEffect(
    () => () => {
      cancelPendingWidthRaf();
    },
    [cancelPendingWidthRaf],
  );

  /*
   * 拖动期不经过 React。面板栏里挂着实时面板、计算机卡和它们各自的轮询 / 查询，
   * 每帧 setWidth 会把整栏 reconciliation 一遍，正好和聊天列「重新换行 + 贴底」抢同一帧；而宽度真的
   * 要改的只有两格 inline style（栏 = width，卡 = width − 24）。这里按单帧 rAF 合批写 DOM，松手才 flush +
   * setWidth + 落盘：一次拖动从 ~60–120 次渲染降到 2 次（开始那一下的 dragging 覆盖层 + 松手）。
   *
   * 不会被 React 覆盖回去：state 在拖动期不变，React 按自己上一次渲染的值 diff inline style，不会重写。
   */
  const applyWidth = (next: number) => {
    liveWidth.current = next;
    pendingWidthRef.current = next;
    if (typeof requestAnimationFrame !== "function") {
      pendingWidthRef.current = null;
      commitWidthDom(next);
      return;
    }
    if (widthRafRef.current !== null) return;
    widthRafRef.current = requestAnimationFrame(() => {
      widthRafRef.current = null;
      if (pendingWidthRef.current === null) return;
      const target = pendingWidthRef.current;
      pendingWidthRef.current = null;
      commitWidthDom(target);
    });
  };

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    snapshotReflowGlide();
    start.current = { x: event.clientX, width };
    liveWidth.current = width;
    pendingWidthRef.current = null;
    setDragging(true);
    event.currentTarget.setPointerCapture(event.pointerId);
  };
  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!start.current) return;
    const next = Math.round(
      Math.min(
        MAX_WIDTH,
        Math.max(
          MIN_WIDTH,
          start.current.width + start.current.x - event.clientX,
        ),
      ),
    );
    if (next !== liveWidth.current) applyWidth(next);
  };
  /*
   * 右栏宽度和展开 / 收起按机器人记（DESIGN.md §88）：换了机器人，在绘制之前换成它上次的样子；
   * 没记过的机器人用全局最后一次的宽度。
   */
  const { botId: widthBot } = usePanelBot();
  const widthBotRef = useRef(widthBot);
  widthBotRef.current = widthBot;
  useLayoutEffect(() => {
    cancelPendingWidthRaf();
    pendingWidthRef.current = null;
    const remembered = showRailFor(widthBot);
    const next =
      (remembered !== undefined ? clampRailWidth(remembered) : null) ??
      storedWidth();
    liveWidth.current = next;
    setWidth(next);
  }, [widthBot, cancelPendingWidthRaf]);
  const keepWidth = (w: number) => {
    writeStoredPreference(WIDTH_KEY, String(w));
    setBotUi(widthBotRef.current, { railWidth: w });
  };

  const onPointerUp = () => {
    if (!start.current) return;
    start.current = null;
    flushWidthDom();
    setDragging(false);
    // 拖动期只写了 DOM：到这里才把最终宽度交给 React + localStorage / 按机器人记的那份。
    const next = liveWidth.current;
    setWidth(next);
    keepWidth(next);
  };

  // Ctrl+Alt+B（⌘⌥B）切换宽屏右栏。
  useWindowEvent(
    "keydown",
    onScreen
      ? (event) => {
          if (!matchesHotkey(event, PANEL_RAIL_HOTKEY)) return;
          if (!wide) return;
          event.preventDefault();
          togglePanelRail();
        }
      : null,
  );

  const railVisible = (wide ? open : sheetOpen) && onScreen;
  // 宽窗展开/收起改由单次布局落位 + 卡片纯 GPU 滑移完成（避免 260ms width/padding 逐帧挤压重排聊天区）。
  const [railMotion, setRailMotion] = useState<"idle" | "opening" | "closing">(
    "idle",
  );
  const [prevWideOpen, setPrevWideOpen] = useState({ wide, open });
  if (prevWideOpen.wide !== wide || prevWideOpen.open !== open) {
    const nextMotion: "idle" | "opening" | "closing" =
      prevWideOpen.wide && wide && prevWideOpen.open !== open
        ? open
          ? "opening"
          : "closing"
        : "idle";
    setPrevWideOpen({ wide, open });
    if (railMotion !== nextMotion) setRailMotion(nextMotion);
  }
  useTimeout(
    () => setRailMotion("idle"),
    railMotion === "opening" ? 260 : railMotion === "closing" ? 220 : null,
    `${railMotion}:${open}:${wide}`,
  );
  const handleCardAnimationEnd = useCallback(
    (event: ReactAnimationEvent<HTMLElement>) => {
      if (event.target !== event.currentTarget) return;
      if (
        event.animationName === "rail-card-enter" ||
        event.animationName === "rail-card-exit"
      ) {
        setRailMotion("idle");
      }
    },
    [],
  );
  // 窄窗口与小窗均由顶栏唯一工作台钮（◨）开合抽屉，不再挂右边缘把手或推偏消息列。
  // 谁打开的抽屉：关掉后把焦点还给它。右边缘把手打开时它自己已被卸载，这里会是 null，回落到把手。
  const sheetOpener = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (!sheetOpen || !onScreen || wide) return;
    const active = document.activeElement;
    sheetOpener.current =
      active instanceof HTMLElement && active !== document.body ? active : null;
  }, [sheetOpen, onScreen, wide]);
  const sheetFinalFocus = useCallback(
    () => panelSheetFinalFocus(sheetOpener.current),
    [],
  );
  // 关掉抽屉后窗口又变宽：抽屉的状态不带过去。
  useExternalConnection(wide, () => {
    setPanelSheetOpen(false);
  });
  // 右栏整体藏起（精简模式 / 设置 / 管理）：清掉窄窗抽屉展开态，避免切回标准模式时旧抽屉幽灵弹出；
  // 不动计算机 watch 记忆。
  useExternalConnection(!onScreen, () => {
    setPanelSheetOpen(false);
  });

  // 浏览器深链接和手动接管共用 watch。退出后回到之前的动态或面板。
  const chat = useCurrentBotChat();
  const computerOn = Boolean(chat?.computerOpen);
  const computerTitle = chat?.canComputer
    ? t("panelRail.computerTitle.browserFiles")
    : t("panelRail.computerTitle.activity");
  /*
   * 窄屏抽屉的状态模型（CB-098 QA 第三轮）：
   *  - 抽屉只占一条历史记录（overlay-back 的标记）；抽屉里切标签一律 replace。
   *  - popstate 是唯一真相：返回 = 关抽屉 + 清掉计算机的记忆，这条路径不写地址、不压标记。
   *  - 只有带着 `watch=true` 新进入页面（深链接 / 刷新）才以 `restore` 打开抽屉（不压标记）。
   */
  const firstComputerRun = useRef(true);
  useExternalConnection(`${computerOn}:${wide}`, () => {
    const first = firstComputerRun.current;
    firstComputerRun.current = false;
    if (!onScreen || !computerOn) return;
    if (wide) {
      setPanelRailOpen(true);
      return;
    }
    // 返回把地址带回 `watch=true`：在离开，不是要看计算机，不拉抽屉。
    if (lastHistoryEventWasPop()) return;
    openPanelSheet(first && overlayHistoryMode() ? "restore" : "user");
  });
  const latestChat = useRef(chat);
  latestChat.current = chat;
  const railBotId = widthBot;
  const closeComputer = useCallback(() => {
    const current = latestChat.current;
    if (current?.computerOpen) current.toggleComputer();
  }, []);
  const collapseWide = useCallback(() => {
    setPanelRailOpen(false);
  }, []);
  const closeSheet = useCallback(
    // onCollapse 被直接绑到 onClick 上时拿到的是 MouseEvent——只有显式 "back" 才算返回关闭。
    (reason?: OverlayCloseReason) => {
      closeRailSheet(reason === "back" ? "back" : "user", {
        agentId: latestChat.current?.agentId,
        closeComputer,
        closeSheet: () => setPanelSheetOpen(false),
      });
    },
    [closeComputer],
  );
  // 返回键 / 浏览器返回先关面板抽屉（CB-098）；右栏被隐藏时不拦截返回栈。
  useBackDismiss(
    !wide && sheetOpen && onScreen,
    closeSheet,
    panelSheetOpenSource(),
  );
  // 抽屉和常驻栏用同一张卡片、同一个内容宽度；24px 是常驻栏左右的留边。
  const cardWidth = width - CARD_INSET;
  const panelBody = (
    <ScopedErrorBoundary
      resetKey={railBotId ?? ""}
      scope="sidebar"
      title={t("panelRail.errorTitle")}
      variant="sidebar"
    >
      <PanelRailBody
        active={railVisible}
        controlsId={wide ? "chisabot-panel-rail" : "chisabot-panel-sheet"}
        drawer={!wide}
        onCollapse={wide ? collapseWide : closeSheet}
        showHotkey={wide}
        width={width}
      />
    </ScopedErrorBoundary>
  );

  if (!wide) {
    // 窄窗口从顶栏打开右侧抽屉。
    return (
      <Sheet
        onOpenChange={(next) =>
          next ? openPanelSheet("user") : closeSheet("user")
        }
        open={sheetOpen && onScreen}
      >
        <SheetContent
          className={cn(PANEL_CARD_CLASS, "rail-sheet lg-surface")}
          id="chisabot-panel-sheet"
          finalFocus={sheetFinalFocus}
          initialFocus={panelSheetInitialFocus}
          showCloseButton={false}
          side="right"
          style={{ width: cardWidth }}
        >
          <SheetTitle className="sr-only">
            {computerOn ? computerTitle : t("panelRail.title")}
          </SheetTitle>
          <SheetDescription className="sr-only">
            {t("panelRail.description")}
          </SheetDescription>
          {panelBody}
        </SheetContent>
      </Sheet>
    );
  }

  const keepLayoutBox = open || railMotion === "closing";

  return (
    <aside
      aria-hidden={open ? undefined : true}
      aria-label={t("panelRail.title")}
      className={cn(
        "glass-rail a-rail relative flex h-full min-h-0 shrink-0 flex-col",
        dragging && "select-none is-dragging",
        !open && "is-collapsed",
        className,
      )}
      data-rail-motion={railMotion !== "idle" ? railMotion : undefined}
      data-state={open ? "expanded" : "collapsed"}
      id="chisabot-panel-rail"
      inert={!open}
      ref={railRef}
      style={
        keepLayoutBox
          ? { width }
          : { width: 0, paddingLeft: 0, paddingRight: 0 }
      }
    >
      {/* biome-ignore lint/a11y/useSemanticElements: a draggable splitter has no native element. */}
      <div
        aria-label={t("panelRail.resizeAria")}
        aria-orientation="vertical"
        aria-valuemax={MAX_WIDTH}
        aria-valuemin={MIN_WIDTH}
        aria-valuenow={width}
        className={cn("glass-rail-handle", dragging && "is-dragging")}
        onDoubleClick={() => {
          setWidth(DEFAULT_WIDTH);
          keepWidth(DEFAULT_WIDTH);
        }}
        onKeyDown={(event) => {
          if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
          const next = Math.min(
            MAX_WIDTH,
            Math.max(
              MIN_WIDTH,
              width + (event.key === "ArrowLeft" ? 20 : -20),
            ),
          );
          setWidth(next);
          keepWidth(next);
        }}
        onPointerCancel={onPointerUp}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        role="separator"
        tabIndex={0}
      />
      {dragging ? (
        <div className="fixed inset-0 z-chrome cursor-col-resize" />
      ) : null}
      {/* 方案 A 连体窗格：右栏直接归属于外层单体玻璃壳，无二次 blur 叠层，靠细分隔线与底色梯度区分层次。 */}
      <section
        className={PANEL_CARD_CLASS}
        data-surface="bare"
        onAnimationEnd={handleCardAnimationEnd}
        ref={cardRef}
        style={{ width: cardWidth }}
      >
        {wideBodyReady ? panelBody : null}
      </section>
    </aside>
  );
}

const PanelRailBody = memo(function PanelRailBody({
  active,
  onCollapse,
  controlsId,
  showHotkey,
  width,
  drawer,
}: {
  /** 右栏当前处于可见展开态（折叠、抽屉关闭或隐藏在设置页后为 false，暂停后台轮询）。 */
  active: boolean;
  onCollapse: () => void;
  controlsId: string;
  showHotkey: boolean;
  /** 右栏实测宽度（栏宽，不是卡片内容宽）：看板据此决定能不能并排。 */
  width: number;
  /** 窄窗口抽屉：面板看板永远单列。 */
  drawer: boolean;
}) {
  const t = useT();
  const { botId } = usePanelBot();
  // CB-100c：机器人名单还在加载时不说「还没有可用的机器人」（首屏会闪一下这句假话）。
  const rosterPending = useQuery(agentListQueryOptions()).isPending;
  const current = useCurrentBotChat();
  const chat = current?.agentId === botId ? current : null;
  const channelId = useParams({
    strict: false,
    select: (params) => (params as { channelId?: string }).channelId,
  });
  const section = useRailSection(botId);
  const activity = useBotActivity(botId);
  const inProgress = activity === "working" || activity === "thinking";
  const tab = chat?.computerOpen ? "computer" : section;
  const tasksSummary = useRailTasksSummary(active);
  const pinned = usePinnedPanel(botId);
  const personal = usePersonalPanels(currentDraftFileAccount(), botId);
  const [createFor, setCreateFor] = useState<string | null>(null);
  const creating = Boolean(personal.key && createFor === personal.key);
  const pinnedPersonal = personal.items.some((panel) => panel.id === pinned);
  const watchingPanels =
    tab === "panels" ||
    (tab === "activity" && Boolean(pinned && !pinned.startsWith("local:")));
  const liveList = useLivePanels(botId, { active: active && watchingPanels });
  const staleServerPin =
    Boolean(botId) &&
    Boolean(pinned && !pinned.startsWith("local:")) &&
    liveList.isSuccess &&
    !liveList.data.some((panel) => panel.id === pinned);
  useExternalConnection(
    staleServerPin && botId && pinned ? `${botId}\0${pinned}` : false,
    () => {
      if (botId) setPinnedPanel(botId, null);
    },
  );
  const showPinned =
    tab === "activity" &&
    Boolean(pinned) &&
    (pinnedPersonal ||
      Boolean(liveList.data?.some((panel) => panel.id === pinned)));
  const choose = (next: RailSection) => {
    setRailSection(botId, next);
    if (chat?.computerOpen) chat.toggleComputer();
  };
  // 没有面板时不加载卡片渲染（json-render、图表……，按需块）；一旦有过就一直挂着，
  // 删掉最后一张后「撤销」还要靠 LivePanelList 里的 mutation。
  const hasLive = (liveList.data?.length ?? 0) > 0;
  const [liveMounted, setLiveMounted] = useState(false);
  if (hasLive && watchingPanels && !liveMounted) setLiveMounted(true);
  // 「任务」卡片连同其 43 KB 样式表与详情弹窗仅在打开任务标签时按需加载，避免拖重全站首屏外壳。
  const [tasksMounted, setTasksMounted] = useState(tab === "tasks");
  if (tab === "tasks" && !tasksMounted) setTasksMounted(true);
  const stageActionsSlot = useStageActionsSlot();
  const moveActionsToStage =
    !drawer &&
    Boolean(desktopWindow()?.platform) &&
    desktopWindow()?.platform !== "darwin";
  const headActions = (
    <div className="rail-head-actions">
      {tab === "activity" && chat?.canComputer && !chat.needsYou ? (
        <ToggleTip label={t("panelRail.openComputer")} side="bottom">
          <button
            aria-label={t("panelRail.openComputer")}
            className="rail-head-icon"
            data-testid="rail-tab-computer"
            onClick={chat.toggleComputer}
            type="button"
          >
            <IconBrowser className="size-4" stroke={1.8} />
          </button>
        </ToggleTip>
      ) : null}
      {tab !== "tasks" && botId && (drawer || tasksSummary.badgeCount > 0) ? (
        <ToggleTip label={t("panelRail.tasks")} side="bottom">
          <button
            aria-label={
              tasksSummary.badgeCount
                ? t("panelRail.tasksAriaWithCount", {
                    count: tasksSummary.badgeCount,
                  })
                : t("panelRail.tasks")
            }
            className="rail-head-icon relative"
            data-testid="rail-tab-tasks"
            onClick={() => choose("tasks")}
            type="button"
          >
            <IconChecklist className="size-4" stroke={1.8} />
            {tasksSummary.badgeCount > 0 ? (
              <span
                aria-hidden
                className="rail-tabs-count"
                data-tone={tasksSummary.approvalCount ? "warning" : "info"}
              >
                {tasksSummary.badgeCount > 99 ? "99+" : tasksSummary.badgeCount}
              </span>
            ) : null}
          </button>
        </ToggleTip>
      ) : null}
      {tab === "panels" && botId ? (
        <RailAddPanelMenu
          drawer={drawer}
          onAddPersonal={
            personal.key ? () => setCreateFor(personal.key) : undefined
          }
          onCloseDrawer={drawer ? onCollapse : undefined}
        />
      ) : null}
      <ToggleTip
        keys={showHotkey ? PANEL_RAIL_HOTKEY_LABEL : undefined}
        label={drawer ? t("panelRail.closeDrawer") : t("panelRail.collapse")}
        side="bottom"
      >
        <button
          aria-controls={controlsId}
          aria-expanded={true}
          aria-label={
            drawer ? t("panelRail.closeDrawer") : t("panelRail.collapse")
          }
          className="rail-head-icon"
          data-testid={drawer ? "panel-sheet-close" : "panel-rail-close"}
          onClick={onCollapse}
          type="button"
        >
          <IconLayoutSidebarRight aria-hidden size={16} stroke={1.8} />
        </button>
      </ToggleTip>
    </div>
  );

  return (
    <>
      <header className="rail-head">
        {tab === "computer" || tab === "tasks" ? (
          <button
            className="rail-return"
            onClick={() =>
              tab === "computer" ? chat?.toggleComputer() : choose("activity")
            }
            type="button"
          >
            <IconArrowLeft aria-hidden className="size-4" stroke={1.8} />
            {tab === "tasks"
              ? t("panelRail.tasks")
              : chat?.canComputer
                ? drawer
                  ? t("panelRail.computerTitle.browserFiles")
                  : t("panelRail.browser")
                : t("panelRail.computerTitle.activity")}
          </button>
        ) : (
          <GlassTabs
            ariaLabel={t("panelRail.tabsAria")}
            className="rail-tabs"
            items={[
              {
                value: "activity",
                label: (
                  <>
                    {t("panelRail.tab.activity")}
                    {chat?.needsYou || (tab !== "activity" && inProgress) ? (
                      <span
                        className="rail-tabs-dot"
                        role="img"
                        aria-label={
                          chat?.needsYou
                            ? t("panelRail.tab.needsYou")
                            : t("panelRail.tab.inProgress")
                        }
                      />
                    ) : null}
                  </>
                ),
                testId: "rail-tab-activity",
              },
              {
                value: "panels",
                label: t("panelRail.tab.panels"),
                testId: "rail-tab-panels",
              },
            ]}
            onValueChange={choose}
            role="radiogroup"
            tabClassName="rail-tabs-item"
            value={tab}
          />
        )}
        {moveActionsToStage ? null : headActions}
        {/* 右栏头部是拖窗区，但它晚于顶栏渲染、会盖掉窗口按钮的 no-drag 挖孔；
         * 末尾这一小块把窗控所在区域再标回 no-drag，窗口按钮点击才不会被当成拖窗。 */}
        <span aria-hidden className="rail-head-drag-guard" />
      </header>
      {moveActionsToStage && active && stageActionsSlot
        ? createPortal(headActions, stageActionsSlot)
        : null}

      {tab === "activity" ? (
        <div
          className="rail-pane rail-log"
          data-active="true"
          key={channelId ?? botId}
        >
          {chat?.needsYou ? (
            <button
              className="rail-handoff"
              onClick={chat.toggleComputer}
              type="button"
            >
              <IconBrowser aria-hidden className="size-4" />
              {t("panelRail.handoff")}
            </button>
          ) : null}
          <div className="glass-rail-scroll rail-log-scroll">
            {active && botId && channelId ? (
              <ActivityOutlet
                botId={botId}
                channelId={channelId}
                drawer={drawer}
              />
            ) : null}
            <p className="rail-log-empty">
              <IconActivity aria-hidden size={25} stroke={1.6} />
              {rosterPending
                ? t("panelRail.loading")
                : chat?.freshTopic
                  ? t("panelRail.waitingFirstMessage")
                  : t("panelRail.emptyActivity")}
            </p>
          </div>
        </div>
      ) : null}

      <div
        aria-hidden={(tab !== "panels" && !showPinned) || undefined}
        className={cn(
          "rail-pane flex min-h-0 flex-1 flex-col gap-[10px]",
          showPinned && "rail-pinned",
        )}
        data-active={tab === "panels" || showPinned}
        hidden={tab !== "panels" && !showPinned}
      >
        <div className="glass-rail-scroll relative flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto">
          {!botId ? (
            <RailNote>
              {rosterPending
                ? t("panelRail.loadingBots")
                : t("panelRail.noBots")}
            </RailNote>
          ) : (
            <>
              {active &&
              (tab === "panels" || (showPinned && pinnedPersonal)) &&
              (creating || personal.items.length > 0) ? (
                <PersonalPanels
                  botId={botId}
                  channelId={channelId}
                  creating={creating}
                  key={personal.key}
                  onClose={() => setCreateFor(null)}
                  pinned={pinned}
                  pinnedOnly={tab === "activity"}
                  store={personal}
                />
              ) : null}
              {liveMounted || (watchingPanels && hasLive) ? (
                <LivePanelList
                  active={active && (tab === "panels" || Boolean(showPinned))}
                  botId={botId}
                  drawer={drawer}
                  pinnedOnly={tab === "activity"}
                  width={width}
                />
              ) : null}
              {tab !== "panels" ? null : liveList.isPending &&
                !liveList.data ? (
                <div
                  aria-busy="true"
                  className="flex flex-col gap-3 p-1"
                  data-testid="rail-panels-skeleton"
                  role="status"
                >
                  <Skeleton className="h-28 w-full rounded-2xl" />
                  <Skeleton className="h-20 w-full rounded-2xl" />
                </div>
              ) : liveList.isError && !liveList.data ? (
                <ErrorCard
                  action={
                    <Button
                      className="mt-2"
                      data-testid="rail-panels-retry"
                      disabled={liveList.isFetching}
                      onClick={() => void liveList.refetch()}
                      size="sm"
                      type="button"
                      variant="outline"
                    >
                      {liveList.isFetching
                        ? t("panelRail.retrying")
                        : t("common.retry")}
                    </Button>
                  }
                  className="m-1"
                  description={t("panelRail.loadErrorDescription")}
                  detail={
                    liveList.error instanceof Error
                      ? liveList.error.message
                      : undefined
                  }
                  title={t("panelRail.loadErrorTitle")}
                />
              ) : liveList.isSuccess &&
                !personal.items.length &&
                (liveList.data?.length ?? 0) === 0 ? (
                <div
                  className="rail-empty lg-card lg-surface flex flex-col items-center gap-3"
                  data-surface="panel"
                >
                  <span aria-hidden className="rail-empty-emblem">
                    <IconLayoutGrid className="size-5" stroke={1.65} />
                  </span>
                  <div className="rail-empty-title">
                    {t("panelRail.emptyTitle")}
                  </div>
                  <p className="rail-empty-desc">
                    {t("panelRail.emptyDescription")}
                  </p>
                </div>
              ) : null}
            </>
          )}
        </div>
      </div>

      <div
        aria-hidden={tab !== "tasks" || undefined}
        className="rail-pane flex min-h-0 flex-1 flex-col gap-[10px]"
        data-active={tab === "tasks"}
        hidden={tab !== "tasks"}
      >
        <div className="glass-rail-scroll relative flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto">
          <RailTasksActiveContext value={active && tab === "tasks"}>
            <RailTasksSummaryContext value={tasksSummary}>
              {tasksMounted ? <TasksRailCard /> : null}
            </RailTasksSummaryContext>
          </RailTasksActiveContext>
        </div>
      </div>

      {chat?.canComputer ? (
        <RailComputerPane
          active={active && tab === "computer"}
          agentId={chat.agentId}
          fallbackName={chat.fallbackName}
          key={`computer:${chat.agentId}`}
        />
      ) : active && chat?.computerOpen ? (
        <div className="rail-pane glass-rail-scroll" data-active="true">
          <RailNote>{t("panelRail.cloudBrowserDisabled")}</RailNote>
          <ActivityArchive
            computerId={chat.agentId}
            historyOnly
            key={chat.agentId}
          />
        </div>
      ) : null}
    </>
  );
});

/** 抽屉顶栏里能拿 Tab 焦点的控件（按 DOM 顺序取第一个）。 */
export const PANEL_SHEET_HEAD_FOCUSABLE =
  '.rail-head :is(button:not(:disabled), a[href], [tabindex]):not([tabindex^="-"]):not([hidden])';

/**
 * 面板抽屉打开时把焦点给谁（P2-2，FIX-PLAN §3 4e）。
 *
 * 和 Base UI 默认（`createDefaultInitialFocus`：触屏给抽屉本身，其余给第一个可 Tab 的元素）落点相同，
 * 但默认实现要把整只抽屉里每个候选元素都 getComputedStyle 一遍判断可见性，抽屉刚挂上时这是一次
 * 90–300ms 的强制样式重算（4x 降速）。抽屉里第一个可 Tab 的元素永远在顶栏（分段切换 / 新建 / 关闭），
 * 顶栏始终可见，所以直接按 DOM 顺序取；万一取不到再交回默认逻辑。
 */
export function panelSheetInitialFocus(
  openType: string,
): HTMLElement | boolean | null {
  const sheet = document.getElementById("chisabot-panel-sheet");
  if (openType === "touch") return sheet;
  return sheet?.querySelector<HTMLElement>(PANEL_SHEET_HEAD_FOCUSABLE) ?? true;
}

/**
 * 面板抽屉关闭后焦点落到哪里。打开时抽屉把右边缘的「打开面板」把手卸载了，Base UI 默认想还给的
 * 触发元素已经不在文档里，焦点就掉到 BODY。这里：打开者还在、且不在抽屉里 → 还给它；
 * 否则还给关闭后重新挂上的把手；都没有再交回 Base UI 默认逻辑。
 */
export function panelSheetFinalFocus(
  opener: HTMLElement | null,
): HTMLElement | boolean {
  if (opener?.isConnected && !opener.closest("#chisabot-panel-sheet")) {
    return opener;
  }
  return (
    document.querySelector<HTMLElement>(
      'button[aria-controls="chisabot-panel-sheet"]',
    ) ?? true
  );
}

const ActivityArchive = lazyPart<{ computerId: string; historyOnly: true }>(
  () => import("@/components/computer/activity-log").then((m) => m.ActivityLog),
  <Skeleton className="h-40 w-full" />,
);

/** 首次打开后保留当前 Bot 的接管状态。隐藏时暂停截图与活动刷新。 */
function RailComputerPane({
  active,
  agentId,
  fallbackName,
}: {
  active: boolean;
  agentId: string;
  fallbackName?: string;
}) {
  const agents = useQuery(agentListQueryOptions());
  const name = agents.data?.find((a) => a.id === agentId)?.name ?? fallbackName;
  const [mounted, setMounted] = useState(active);
  if (active && !mounted) setMounted(true);
  if (!mounted) return null;
  return (
    <div
      aria-hidden={!active || undefined}
      className="rail-pane glass-rail-scroll flex min-h-0 flex-1 flex-col overflow-y-auto"
      data-active={active}
      hidden={!active}
    >
      <KeptVisibleContext value={active}>
        <ComputerViewPanel agentId={agentId} name={name} variant="rail" />
      </KeptVisibleContext>
    </div>
  );
}

/**
 * 电脑面板（远程桌面、VNC、预览……）只在打开电脑页时才用到，按需加载，别压在每个页面的首屏外壳里
 * （DESIGN.md §41.5）。
 */
const ComputerViewPanel = lazyPart<{
  agentId: string;
  name?: string;
  variant?: "pane" | "rail";
}>(
  () =>
    import("@/components/computer/computer-panel").then(
      (m) => m.ComputerViewPanel,
    ),
  <Skeleton className="h-40 w-full" />,
);

const PersonalPanels = lazyPart<PersonalPanelsProps>(
  () => import("./personal-panels").then((module) => module.PersonalPanels),
  <Skeleton className="h-24 w-full" />,
);

/** 实时面板卡片（json-render 渲染、图表、菜单）同理：数据在 live-panels-query 里先取，卡片按需加载。 */
const LivePanelList = lazyPart<{
  active?: boolean;
  botId: string;
  width?: number;
  drawer?: boolean;
  pinnedOnly?: boolean;
}>(
  () => import("./live-panels").then((m) => m.LivePanelList),
  <Skeleton className="h-24 w-full" />,
);

/** 右栏「任务」卡及其 43 KB 样式表：角标由 rail-tasks-summary 轻量查询驱动，卡片本体打开「任务」标签时再下载。 */
const TasksRailCard = lazyPart(
  () => import("./tasks-rail-card").then((m) => m.TasksRailCard),
  <Skeleton className="h-28 w-full rounded-2xl" />,
);

function RailNote({ children }: { children: React.ReactNode }) {
  return (
    <p
      className="glass-card p-4 text-muted-foreground text-sm"
      data-surface="inset"
    >
      {children}
    </p>
  );
}

/**
 * 右栏头部的「＋」新建面板入口（CB-094，DESIGN.md §114）：
 * 已有面板以后也能随时挑一个预设填进聊天输入框（chisabot-prefill，不自动发送），点「换一批」轮换预设。
 */
function RailAddPanelMenu({
  drawer,
  onCloseDrawer,
  onAddPersonal,
}: {
  drawer: boolean;
  onCloseDrawer?: () => void;
  onAddPersonal?: (() => void) | undefined;
}) {
  const t = useT();
  const [batch, setBatch] = useState(0);
  const presets = panelPresetBatch(batch, 3, t);
  const prefill = (prompt: string) => {
    dispatchComposerPrefill(prompt);
    if (drawer && onCloseDrawer) onCloseDrawer();
  };
  return (
    <DropdownMenu>
      <ToggleTip label={t("panelRail.addPanel")} side="bottom">
        <DropdownMenuTrigger
          render={
            <button
              aria-label={t("panelRail.addPanel")}
              className="rail-head-icon ch-content-enter"
              data-testid="rail-add-panel-btn"
              type="button"
            />
          }
        >
          <IconPlus className="size-4" stroke={1.8} />
        </DropdownMenuTrigger>
      </ToggleTip>
      <DropdownMenuContent align="end" className="glass-pop w-[256px] p-1.5">
        {onAddPersonal ? (
          <>
            <DropdownMenuItem className="glass-mi" onClick={onAddPersonal}>
              <IconLayoutGrid className="size-4" />
              {t("panelRail.addPersonal")}
            </DropdownMenuItem>
            <DropdownMenuSeparator className="glass-sep" />
          </>
        ) : null}
        <div className="flex items-center justify-between px-2.5 py-1 text-xs text-muted-foreground">
          <span>{t("panelRail.presetHint")}</span>
          <button
            aria-label={t("panelRail.shuffleAria")}
            className="ch-press inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium text-foreground/80 transition-colors duration-100 hover:bg-muted"
            data-testid="rail-preset-shuffle"
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              setBatch((n) => n + 1);
            }}
            type="button"
          >
            <IconRefresh className="size-3" />
            {t("panelRail.shuffle")}
          </button>
        </div>
        <DropdownMenuSeparator className="glass-sep" />
        <div className="ch-view-enter" key={batch}>
          {presets.map((preset) => (
            <DropdownMenuItem
              className="glass-mi"
              data-testid={`rail-add-preset-${preset.label.slice(0, 2)}`}
              key={preset.label}
              onClick={() => prefill(preset.prompt)}
            >
              <span className="min-w-0 flex-1 truncate">{preset.label}</span>
            </DropdownMenuItem>
          ))}
        </div>
        <DropdownMenuSeparator className="glass-sep" />
        <DropdownMenuItem
          className="glass-mi text-muted-foreground"
          data-testid="rail-add-custom"
          onClick={() => prefill(t("panelRail.customPrompt"))}
        >
          <span className="min-w-0 flex-1 truncate">
            {t("panelRail.custom")}
          </span>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

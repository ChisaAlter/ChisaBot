import { IconBellRinging } from "@tabler/icons-react";
import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import {
  type CSSProperties,
  type MouseEvent,
  memo,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { BotAvatar } from "@/components/agents/bot-avatar";
import {
  GlassSlideToConfirm,
  GlassSweepOverlay,
  type GlassTabItem,
  GlassTabs,
  useGlassSweep,
} from "@/components/ui/liquid-glass";
import { useOptionalSidebar } from "@/components/ui/sidebar";
import { toast } from "@/components/ui/toast";
import {
  useDocumentEvent,
  useExternalConnection,
  useTimeout,
  useWindowEvent,
} from "@/hooks";
import {
  assignDistinctBusyExpressions,
  BUSY_EXPRESSION_LABELS,
  type BusyExpression,
} from "@/lib/agents/avatar-expressions";
import {
  stopBotActivity,
  useActiveBotIds,
  useBotActivity,
  useCanStopBot,
} from "@/lib/agents/bot-activity";
import { useCurrentBotChat } from "@/lib/agents/bot-chat-context";
import { agentListQueryOptions } from "@/lib/agents/queries";
import {
  type ApprovalDecision,
  approvalInboxOptions,
  decideApproval,
} from "@/lib/approvals";
import { latestChannelFor } from "@/lib/channels/latest";
import { channelListQueryOptions } from "@/lib/channels/queries";
import { ACTIVE_WORKER, useOwnerWorkers } from "@/lib/conversations/workers";
import { usePendingActionCount } from "@/lib/pending-actions";
import { cn } from "@/lib/utils";

/** 单胶囊内展开横向伙伴轨时的推荐上限常量，保留导出以兼容历史引用。 */
export const WORKING_CREW_VISIBLE_LIMIT = 3;

const DONE_ISLAND_MS = 2400;
const EXPANDED_MAX_WIDTH = 420;
export const PORTRAIT_EXPANDED_MAX_WIDTH = 392;
export const PORTRAIT_EXPANDED_MARGIN_PX = 24;
/** 竖屏常规宽度（≥380px）灵动岛两侧为拖拽热区与按钮留出的最小安全距（px）。 */
export const PORTRAIT_ISLAND_MIN_GAP_PX = 18;
/** 极窄视口（<380px）下的降级安全距（px），兼顾拖拽净空与伙伴名可读性。 */
export const PORTRAIT_ISLAND_NARROW_MIN_GAP_PX = 12;
const IDLE_HEIGHT = 32;
const LIVE_HEIGHT = 32;

export function resolvePortraitIslandMinGap(containerWidth: number): number {
  return containerWidth < 380
    ? PORTRAIT_ISLAND_NARROW_MIN_GAP_PX
    : PORTRAIT_ISLAND_MIN_GAP_PX;
}

/**
 * 计算竖屏紧缩态灵动岛在左右控件安全边界内的最大可用净宽：
 * 保证 380–420px 流式态不吃光顶栏拖拽热区，且任何超长伙伴名或并行任务文案均绝不侵入左右顶带按钮。
 */
export function computePortraitMaxCompactWidth({
  leftOccupiedRight,
  rightOccupiedLeft,
  containerWidth,
  minGap,
}: {
  leftOccupiedRight: number;
  rightOccupiedLeft: number;
  containerWidth?: number;
  minGap?: number;
}): number {
  const gap =
    minGap ??
    (typeof containerWidth === "number"
      ? resolvePortraitIslandMinGap(containerWidth)
      : PORTRAIT_ISLAND_MIN_GAP_PX);
  return Math.max(
    0,
    Math.floor(rightOccupiedLeft - leftOccupiedRight - 2 * gap),
  );
}

/**
 * 竖屏灵动岛水平防碰撞居中算法：
 * 在左右控件安全边界（常规 ≥380px 为 18px，极窄 <380px 为 12px）内优先严格居中于容器 50%；
 * 当窄宽或长活动态无法居中时平滑向剩余空隙夹紧，保证与左右按钮零碰撞并留出可拖拽热区。
 */
export function computePortraitIslandCenter({
  containerWidth,
  leftOccupiedRight,
  rightOccupiedLeft,
  islandWidth,
  minGap,
}: {
  containerWidth: number;
  leftOccupiedRight: number;
  rightOccupiedLeft: number;
  islandWidth: number;
  minGap?: number;
}): number {
  const gap = minGap ?? resolvePortraitIslandMinGap(containerWidth);
  const idealCenter = containerWidth / 2;
  const minCenter = leftOccupiedRight + gap + islandWidth / 2;
  const maxCenter = rightOccupiedLeft - gap - islandWidth / 2;
  if (minCenter <= maxCenter) {
    return Math.max(minCenter, Math.min(maxCenter, idealCenter));
  }
  return (leftOccupiedRight + rightOccupiedLeft) / 2;
}

type PortraitTopbarBounds = {
  containerWidth: number;
  leftOccupiedRight: number;
  rightOccupiedLeft: number;
  minGap: number;
  maxCompactWidth: number;
};

function measurePortraitTopbarBounds(
  monolith: HTMLElement,
): PortraitTopbarBounds | null {
  const mRect = monolith.getBoundingClientRect();
  if (!mRect.width) return null;
  const startEl = monolith.querySelector<HTMLElement>(
    ".a-topbar .glass-topbar-start",
  );
  const endEl = monolith.querySelector<HTMLElement>(
    ".a-topbar .glass-topbar-end",
  );
  const leftOccupiedRight = startEl
    ? Math.max(0, startEl.getBoundingClientRect().right - mRect.left)
    : 0;
  const rightOccupiedLeft = endEl
    ? Math.min(mRect.width, endEl.getBoundingClientRect().left - mRect.left)
    : mRect.width;
  const minGap = resolvePortraitIslandMinGap(mRect.width);
  const maxCompactWidth = computePortraitMaxCompactWidth({
    leftOccupiedRight,
    rightOccupiedLeft,
    containerWidth: mRect.width,
    minGap,
  });
  return {
    containerWidth: mRect.width,
    leftOccupiedRight,
    rightOccupiedLeft,
    minGap,
    maxCompactWidth,
  };
}

function measureCompactNaturalWidth(compact: HTMLElement): number {
  const prevWidth = compact.style.width;
  const prevMaxWidth = compact.style.maxWidth;
  compact.style.width = "max-content";
  compact.style.maxWidth = "none";
  const measuredW = Math.ceil(compact.scrollWidth);
  compact.style.width = prevWidth;
  compact.style.maxWidth = prevMaxWidth;
  return measuredW;
}

const ISLAND_AURAS = [
  "rgba(96, 165, 250, 0.44)",
  "rgba(52, 211, 153, 0.44)",
  "rgba(167, 139, 250, 0.44)",
  "rgba(251, 191, 36, 0.42)",
  "rgba(244, 114, 182, 0.44)",
] as const;

function auraForSeed(seed: string): string {
  let hash = 0;
  for (let i = 0; i < seed.length; i += 1) {
    hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  }
  return ISLAND_AURAS[hash % ISLAND_AURAS.length] ?? ISLAND_AURAS[0];
}

function summarizeApprovalTarget(action: {
  toolRef: string;
  effect: string;
  scope: string;
  target: unknown;
  args: unknown;
}): string {
  if (typeof action.target === "string" && action.target.trim()) {
    return action.target.trim();
  }
  if (action.target && typeof action.target === "object") {
    const record = action.target as Record<string, unknown>;
    const candidate =
      record.summary ??
      record.command ??
      record.url ??
      record.path ??
      record.label ??
      record.title;
    if (typeof candidate === "string" && candidate.trim()) {
      return candidate.trim();
    }
  }
  if (action.args && typeof action.args === "object") {
    const record = action.args as Record<string, unknown>;
    const candidate =
      record.command ?? record.summary ?? record.url ?? record.path;
    if (typeof candidate === "string" && candidate.trim()) {
      return candidate.trim();
    }
  }
  const parts = [action.toolRef, action.effect].filter(Boolean);
  return parts.length > 0 ? parts.join(" · ") : "需要你的批准以继续执行";
}

export type WorkingCrewEntry = {
  botId: string;
  name: string;
  seed: string;
  channelId: string | null;
  expression: BusyExpression;
  expressionLabel: string;
  /** 同一 Bot 当前活跃的后台并行任务数（与 ParallelTaskStrip 同源）。 */
  activeParallelCount: number;
};

type IslandState = "live" | "done" | "attention" | "idle";

/**
 * 顶部居中流态灵动伙伴岛（方案 A · v9.3 锁定实现）：
 * - 直接挂载于 `.a-monolith` 顶层（z-index: 65），永不被 `.a-stage { overflow: hidden }` 裁切；
 * - 通过 `ResizeObserver` 监听 `.a-monolith` 与 `.a-stage`，始终严格共轴于中央舞台 50% 水平中点（无论左栏展开/收起、右栏开合）；
 * - 紧缩态为 32px 纯净 Vaso 清透微折射胶囊（999px 圆角），展开态弹性形变为 420px Vaso 玻璃控制卡（22px 圆角 + GlassSweep 扫光 + GlassTabs 伙伴透镜 + GlassSlideToConfirm 防误触停止）。
 */
export const WorkingCrewStrip = memo(function WorkingCrewStrip({
  className,
}: {
  className?: string;
}) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const sidebar = useOptionalSidebar();
  const isMobile = Boolean(sidebar?.isMobile);
  const rootRef = useRef<HTMLElement | null>(null);
  const shellRef = useRef<HTMLElement | null>(null);
  const compactRef = useRef<HTMLButtonElement | null>(null);
  const expandedRef = useRef<HTMLDivElement | null>(null);
  const activeBotIds = useActiveBotIds();
  const currentBotChat = useCurrentBotChat();
  const pendingCount = usePendingActionCount();
  const { sweeping, triggerSweep } = useGlassSweep();
  const agentsQuery = useQuery({
    ...agentListQueryOptions(),
    staleTime: 60_000,
  });
  const channelsQuery = useInfiniteQuery(channelListQueryOptions());
  const ownerWorkersQuery = useOwnerWorkers(true);

  const [expanded, setExpanded] = useState(false);
  const [selectedBusyId, setSelectedBusyId] = useState<string | null>(null);
  const [lastBusy, setLastBusy] = useState<WorkingCrewEntry | null>(null);
  const [doneEntry, setDoneEntry] = useState<WorkingCrewEntry | null>(null);
  const [doneEpoch, setDoneEpoch] = useState(0);

  const approvalsQuery = useQuery({
    ...approvalInboxOptions({ poll: false }),
    enabled: expanded && pendingCount > 0,
  });

  const decideMutation = useMutation({
    mutationFn: ({
      id,
      decision,
    }: {
      id: string;
      decision: ApprovalDecision;
    }) => decideApproval(id, decision),
    onSuccess: (_res, vars) => {
      void queryClient.invalidateQueries({ queryKey: ["approvals"] });
      toast.success(
        vars.decision === "deny" ? "已拒绝本次操作" : "已批准本次操作",
      );
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : "操作失败，请重试");
    },
  });

  const activeWorkersByBot = useMemo(() => {
    const counts = new Map<string, number>();
    for (const worker of ownerWorkersQuery.data ?? []) {
      if (!ACTIVE_WORKER.includes(worker.status)) continue;
      if (!worker.agentId) continue;
      counts.set(worker.agentId, (counts.get(worker.agentId) ?? 0) + 1);
    }
    return counts;
  }, [ownerWorkersQuery.data]);

  const entries = useMemo<WorkingCrewEntry[]>(() => {
    const channels = channelsQuery.data ?? [];
    const agents = agentsQuery.data ?? [];
    const agentMap = new Map(agents.map((item) => [item.id, item]));
    const channelByBot = new Map<string, string>();
    const workingIds: string[] = [];
    const seen = new Set<string>();

    const addWorking = (botId: string, channelId: string | null) => {
      if (!botId) return;
      if (channelId && !channelByBot.has(botId)) {
        channelByBot.set(botId, channelId);
      }
      if (!seen.has(botId)) {
        seen.add(botId);
        workingIds.push(botId);
      }
    };

    for (const botId of activeBotIds) {
      const latest = latestChannelFor(botId, channels);
      addWorking(botId, latest?.id ?? null);
    }

    for (const channel of channels) {
      if (!channel.busy) continue;
      if (channel.agentIds.length === 1 && channel.agentIds[0]) {
        addWorking(channel.agentIds[0], channel.id);
      }
    }

    for (const [botId, count] of activeWorkersByBot) {
      if (count <= 0) continue;
      const latest = latestChannelFor(botId, channels);
      addWorking(botId, latest?.id ?? null);
    }

    if (workingIds.length === 0) return [];
    const expressions = assignDistinctBusyExpressions(workingIds);

    return workingIds.map((botId) => {
      const profile = agentMap.get(botId);
      const expression = expressions.get(botId) ?? "focused";
      return {
        botId,
        name: profile?.name ?? botId,
        seed: profile?.avatarSeed ?? botId,
        channelId: channelByBot.get(botId) ?? null,
        expression,
        expressionLabel: BUSY_EXPRESSION_LABELS[expression],
        activeParallelCount: activeWorkersByBot.get(botId) ?? 0,
      };
    });
  }, [activeBotIds, activeWorkersByBot, agentsQuery.data, channelsQuery.data]);

  const primaryBusy = entries[0] ?? null;
  const focusedBusy =
    (selectedBusyId
      ? entries.find((item) => item.botId === selectedBusyId)
      : null) ?? primaryBusy;
  const canStopFocused = useCanStopBot(focusedBusy?.botId);
  const lastBusyActivity = useBotActivity(lastBusy?.botId ?? doneEntry?.botId);

  if (primaryBusy) {
    if (
      lastBusy?.botId !== primaryBusy.botId ||
      lastBusy.channelId !== primaryBusy.channelId ||
      lastBusy.expression !== primaryBusy.expression
    ) {
      setLastBusy(primaryBusy);
    }
    if (doneEntry !== null) {
      setDoneEntry(null);
    }
  } else if (lastBusy !== null) {
    if (lastBusyActivity !== "interrupted") {
      setDoneEntry(lastBusy);
      setDoneEpoch(doneEpoch + 1);
    }
    setLastBusy(null);
  } else if (lastBusyActivity === "interrupted" && doneEntry !== null) {
    setDoneEntry(null);
  }

  useTimeout(
    () => setDoneEntry(null),
    doneEntry ? DONE_ISLAND_MS : null,
    doneEpoch,
  );

  const idleBot = useMemo(() => {
    if (!currentBotChat) return null;
    const agents = agentsQuery.data ?? [];
    const channels = channelsQuery.data ?? [];
    const profile = agents.find((item) => item.id === currentBotChat.agentId);
    const latest = latestChannelFor(currentBotChat.agentId, channels);
    return {
      botId: currentBotChat.agentId,
      name:
        profile?.name ?? currentBotChat.fallbackName ?? currentBotChat.agentId,
      title: profile?.title?.trim() || null,
      seed: profile?.avatarSeed ?? currentBotChat.agentId,
      channelId: latest?.id ?? null,
    };
  }, [agentsQuery.data, channelsQuery.data, currentBotChat]);

  const hasIsland =
    entries.length > 0 ||
    doneEntry !== null ||
    idleBot !== null ||
    pendingCount > 0;

  if (!hasIsland && expanded) {
    setExpanded(false);
  }

  const islandState: IslandState =
    entries.length > 0
      ? "live"
      : doneEntry !== null
        ? "done"
        : pendingCount > 0
          ? "attention"
          : "idle";

  const measureAndMorph = useCallback(() => {
    const shell = shellRef.current;
    const compact = compactRef.current;
    const expandedEl = expandedRef.current;
    if (!shell || !compact || !expandedEl) return;
    const monolith = rootRef.current?.closest<HTMLElement>(".a-monolith");
    const isPortrait = monolith?.dataset.mobile === "true";
    if (expanded) {
      const maxW = isPortrait
        ? PORTRAIT_EXPANDED_MAX_WIDTH
        : EXPANDED_MAX_WIDTH;
      const margin = isPortrait ? PORTRAIT_EXPANDED_MARGIN_PX : 28;
      const vw =
        typeof window !== "undefined" ? window.innerWidth : maxW + margin;
      const targetW = Math.min(maxW, Math.max(260, vw - margin));
      const nextExpandedW = `${targetW}px`;
      if (expandedEl.style.width !== nextExpandedW) {
        expandedEl.style.width = nextExpandedW;
      }
      const measuredH = Math.ceil(expandedEl.scrollHeight);
      const nextShellH = measuredH > 0 ? `${measuredH + 2}px` : "auto";
      if (shell.style.maxWidth !== "") {
        shell.style.maxWidth = "";
      }
      if (shell.style.width !== nextExpandedW) {
        shell.style.width = nextExpandedW;
      }
      if (shell.style.height !== nextShellH) {
        shell.style.height = nextShellH;
      }
    } else {
      const h = islandState === "idle" ? IDLE_HEIGHT : LIVE_HEIGHT;
      const measuredW = measureCompactNaturalWidth(compact);
      const portraitBounds =
        isPortrait && monolith ? measurePortraitTopbarBounds(monolith) : null;
      const maxCompactW =
        portraitBounds && portraitBounds.maxCompactWidth > 0
          ? portraitBounds.maxCompactWidth
          : null;
      const naturalShellW = measuredW > 0 ? measuredW + 2 : 0;
      const clampedW =
        naturalShellW > 0
          ? maxCompactW !== null
            ? Math.min(naturalShellW, maxCompactW)
            : naturalShellW
          : 0;
      const nextShellW = clampedW > 0 ? `${clampedW}px` : "auto";
      const nextMaxW = maxCompactW !== null ? `${maxCompactW}px` : "";
      const nextShellH = `${h}px`;
      if (shell.style.maxWidth !== nextMaxW) {
        shell.style.maxWidth = nextMaxW;
      }
      if (shell.style.width !== nextShellW) {
        shell.style.width = nextShellW;
      }
      if (shell.style.height !== nextShellH) {
        shell.style.height = nextShellH;
      }
    }
  }, [expanded, islandState]);

  const primaryBotId =
    primaryBusy?.botId ?? doneEntry?.botId ?? idleBot?.botId ?? "";
  const primaryBotName =
    primaryBusy?.name ?? doneEntry?.name ?? idleBot?.name ?? "";
  const primaryActivityLabel = primaryBusy
    ? primaryBusy.activeParallelCount >= 2
      ? `${primaryBusy.activeParallelCount} 个并行任务运行中`
      : primaryBusy.expressionLabel
    : "";
  const entriesCount = entries.length;

  // 宽屏共轴于中央舞台 .a-stage 水平 50% 中点；竖屏实测顶带左右控件边界，先按净宽夹紧再居中，展开态恒居窗口 50%。
  const syncIslandAxis = useCallback(() => {
    const root = rootRef.current;
    if (!root) return;
    const monolith = root.closest<HTMLElement>(".a-monolith");
    if (!monolith) return;
    const isPortrait = monolith.dataset.mobile === "true";
    if (isPortrait) {
      if (expanded) {
        root.style.left = "50%";
        return;
      }
      const bounds = measurePortraitTopbarBounds(monolith);
      if (!bounds) return;
      const styledW = Number.parseFloat(shellRef.current?.style.width ?? "");
      const rawIslandW =
        Number.isFinite(styledW) && styledW > 0
          ? styledW
          : compactRef.current
            ? (() => {
                const w = measureCompactNaturalWidth(compactRef.current);
                return w > 0 ? w + 2 : 0;
              })()
            : shellRef.current?.getBoundingClientRect().width || 0;
      const islandW =
        bounds.maxCompactWidth > 0
          ? Math.min(rawIslandW, bounds.maxCompactWidth)
          : rawIslandW;
      const centerX = computePortraitIslandCenter({
        containerWidth: bounds.containerWidth,
        leftOccupiedRight: bounds.leftOccupiedRight,
        rightOccupiedLeft: bounds.rightOccupiedLeft,
        islandWidth: islandW,
        minGap: bounds.minGap,
      });
      root.style.left = `${centerX.toFixed(1)}px`;
      return;
    }
    const stage = monolith.querySelector<HTMLElement>(".a-stage");
    if (!stage) return;
    const mRect = monolith.getBoundingClientRect();
    const sRect = stage.getBoundingClientRect();
    if (!mRect.width || !sRect.width) return;
    const centerX = sRect.left - mRect.left + sRect.width / 2;
    root.style.left = `${centerX.toFixed(1)}px`;
  }, [expanded]);

  const measureAndMorphRef = useRef(measureAndMorph);
  measureAndMorphRef.current = measureAndMorph;
  const syncIslandAxisRef = useRef(syncIslandAxis);
  syncIslandAxisRef.current = syncIslandAxis;
  const expandedStateRef = useRef(expanded);
  expandedStateRef.current = expanded;

  useExternalConnection(
    hasIsland ? (isMobile ? "mobile" : "desktop") : false,
    () => {
      const root = rootRef.current;
      const monolith = root?.closest<HTMLElement>(".a-monolith");
      const stage = monolith?.querySelector<HTMLElement>(".a-stage");
      if (!monolith || !stage) return;
      const topbarStart = monolith.querySelector<HTMLElement>(
        ".a-topbar .glass-topbar-start",
      );
      const topbarEnd = monolith.querySelector<HTMLElement>(
        ".a-topbar .glass-topbar-end",
      );
      const compactEl = compactRef.current;
      const runSync = () => syncIslandAxisRef.current();
      const runRemeasureAndSync = () => {
        if (!expandedStateRef.current) {
          measureAndMorphRef.current();
        }
        syncIslandAxisRef.current();
      };

      runRemeasureAndSync();
      const rafId = window.requestAnimationFrame(runRemeasureAndSync);

      let layoutRo: ResizeObserver | null = null;
      let shellRo: ResizeObserver | null = null;
      if (typeof ResizeObserver !== "undefined") {
        layoutRo = new ResizeObserver(runRemeasureAndSync);
        layoutRo.observe(monolith);
        layoutRo.observe(stage);
        if (topbarStart) layoutRo.observe(topbarStart);
        if (topbarEnd) layoutRo.observe(topbarEnd);
        if (compactEl) layoutRo.observe(compactEl);
        if (shellRef.current) {
          shellRo = new ResizeObserver(runSync);
          shellRo.observe(shellRef.current);
        }
      }

      const onTransitionEnd = (event: TransitionEvent) => {
        if (
          event.propertyName === "width" ||
          event.propertyName === "flex-basis"
        ) {
          runSync();
        }
      };
      monolith.addEventListener("transitionend", onTransitionEnd);
      window.addEventListener("resize", runRemeasureAndSync);

      return () => {
        window.cancelAnimationFrame(rafId);
        layoutRo?.disconnect();
        shellRo?.disconnect();
        monolith.removeEventListener("transitionend", onTransitionEnd);
        window.removeEventListener("resize", runRemeasureAndSync);
      };
    },
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: 依赖内容信号变化时重新测量目标宽高，驱动单容器平滑形变与中轴同步
  useLayoutEffect(() => {
    measureAndMorph();
    syncIslandAxis();
  }, [
    measureAndMorph,
    syncIslandAxis,
    isMobile,
    primaryBotId,
    primaryBotName,
    primaryActivityLabel,
    focusedBusy?.botId,
    focusedBusy?.name,
    idleBot?.title,
    entriesCount,
    pendingCount,
    approvalsQuery.dataUpdatedAt,
  ]);

  useWindowEvent("resize", hasIsland ? measureAndMorph : null);

  useDocumentEvent(
    "keydown",
    expanded
      ? (event) => {
          if (event.key === "Escape") {
            setExpanded(false);
          }
        }
      : null,
  );

  useDocumentEvent(
    "pointerdown",
    expanded
      ? (event) => {
          const target = event.target as Node | null;
          if (target && rootRef.current?.contains(target)) {
            return;
          }
          setExpanded(false);
        }
      : null,
  );

  const crewTabItems = useMemo<readonly GlassTabItem<string>[]>(
    () =>
      entries.map((entry) => ({
        value: entry.botId,
        testId: `living-island-crew-chip-${entry.botId}`,
        className: cn(
          "dyn-crew-chip",
          currentBotChat?.agentId === entry.botId && "is-active",
        ),
        label: (
          <>
            <BotAvatar
              agentId={entry.botId}
              decorative
              expression={entry.expression}
              name={entry.name}
              seed={entry.seed}
              size={19}
              working
            />
            <span className="dyn-crew-chip-name">{entry.name}</span>
          </>
        ),
      })),
    [currentBotChat?.agentId, entries],
  );

  if (!hasIsland) return null;

  const heroBot =
    focusedBusy ??
    primaryBusy ??
    doneEntry ??
    (idleBot
      ? {
          botId: idleBot.botId,
          name: idleBot.name,
          seed: idleBot.seed,
          channelId: idleBot.channelId,
          expression: undefined,
          expressionLabel: "在线待命",
        }
      : null);

  const extraCount = Math.max(0, entries.length - 1);
  const auraSeed = heroBot?.seed ?? heroBot?.botId ?? "chisabot-attention";
  const islandStyle = {
    "--island-aura": auraForSeed(auraSeed),
  } as CSSProperties;

  const navigateToEntry = (entry: {
    botId: string;
    channelId: string | null;
  }) => {
    setExpanded(false);
    if (entry.channelId) {
      void navigate({
        to: "/channel/$channelId",
        params: { channelId: entry.channelId },
      });
    } else {
      void navigate({
        to: "/channel/new",
        search: { agent: entry.botId },
      });
    }
  };

  const handleCompactClick = (event: MouseEvent) => {
    event.stopPropagation();
    setExpanded(true);
    triggerSweep();
  };

  const handleConfirmStop = () => {
    if (entries.length === 0) return;
    let stoppedAny = false;
    for (const entry of entries) {
      if (stopBotActivity(entry.botId)) {
        stoppedAny = true;
      }
    }
    if (stoppedAny) {
      setExpanded(false);
      return;
    }
    if (focusedBusy) {
      navigateToEntry(focusedBusy);
    }
  };

  const pendingRequests = (approvalsQuery.data?.requests ?? []).filter(
    (req) => req.status === "pending",
  );
  const topRequest = pendingRequests[0] ?? null;
  const topQuestion = approvalsQuery.data?.questions?.[0] ?? null;
  const agentNameById = new Map(
    (agentsQuery.data ?? []).map((item) => [item.id, item.name]),
  );
  const approvalBotName = topRequest
    ? (agentNameById.get(topRequest.action.botId) ?? topRequest.action.botId)
    : topQuestion
      ? (agentNameById.get(topQuestion.botId) ?? topQuestion.botId)
      : (heroBot?.name ?? "助手");
  const approvalTitle = topRequest
    ? `${approvalBotName} · 等待批准`
    : topQuestion
      ? `${approvalBotName} · 向你提问`
      : `有 ${pendingCount} 项待确认操作`;
  const approvalDesc = topRequest
    ? summarizeApprovalTarget(topRequest.action)
    : topQuestion
      ? topQuestion.question
      : "点击前往待处理中心查看并确认";

  const compactAriaLabel = primaryBusy
    ? `${primaryBusy.name}（${primaryActivityLabel}），点击展开实时控制面`
    : doneEntry
      ? `${doneEntry.name} 已完成本轮回复，点击查看`
      : islandState === "attention"
        ? `有 ${pendingCount} 项待确认操作，点击展开处理`
        : `${heroBot?.name ?? "助手"} 在线待命，点击展开实时控制面`;

  return (
    <nav
      aria-label="顶部灵动伙伴岛"
      className={cn(
        "working-crew-strip island-mount",
        expanded && "expanded",
        className,
      )}
      data-expanded={expanded ? "true" : "false"}
      data-island-state={islandState}
      data-surface="bare"
      data-testid="working-crew-strip"
      ref={rootRef}
    >
      <section
        aria-label="实时活动灵动岛"
        className={cn(
          "dyn-shell living-island-main lg-surface",
          expanded && "expanded",
          sweeping && "is-sweeping",
        )}
        data-expanded={expanded ? "true" : "false"}
        data-state={islandState}
        data-surface="elevated"
        data-testid="living-island-shell"
        ref={shellRef}
        style={islandStyle}
      >
        <GlassSweepOverlay />
        {/* 收起 / 实时活动横向条：32px 紧凑水晶胶囊，height: 100% 严格光学居中，绝无下拉箭头与右侧分身圆泡 */}
        <button
          aria-expanded={expanded}
          aria-label={compactAriaLabel}
          className="dyn-compact-view working-crew-chip"
          data-bot-id={primaryBusy?.botId ?? heroBot?.botId}
          data-expression={
            primaryBusy
              ? primaryBusy.expression
              : doneEntry
                ? "happy-squint"
                : undefined
          }
          data-testid={
            primaryBusy
              ? `working-crew-chip-${primaryBusy.botId}`
              : heroBot
                ? `working-crew-chip-${heroBot.botId}`
                : "living-island-compact"
          }
          onClick={handleCompactClick}
          ref={compactRef}
          tabIndex={expanded ? -1 : 0}
          type="button"
        >
          {islandState === "live" && primaryBusy ? (
            <>
              <BotAvatar
                agentId={primaryBusy.botId}
                decorative
                expression={primaryBusy.expression}
                name={primaryBusy.name}
                seed={primaryBusy.seed}
                size={19}
                working
              />
              <span aria-hidden className="pulse-dot" />
              <span className="dyn-name working-crew-name">
                {primaryBusy.name}
              </span>
              <span className="dyn-activity working-crew-mood">
                {primaryActivityLabel}
              </span>
              <span aria-hidden className="dyn-wave living-island-wave">
                <span />
                <span />
                <span />
              </span>
              {extraCount > 0 ? (
                <span
                  className="lg-badge dyn-multi-count"
                  data-testid="working-crew-more"
                >
                  {`+${extraCount}`}
                </span>
              ) : null}
            </>
          ) : islandState === "done" && doneEntry ? (
            <>
              <BotAvatar
                agentId={doneEntry.botId}
                decorative
                expression="happy-squint"
                name={doneEntry.name}
                seed={doneEntry.seed}
                selected
                size={19}
              />
              <span className="dyn-name working-crew-name">
                {doneEntry.name}
              </span>
              <span className="dyn-activity working-crew-mood">{"已完成"}</span>
            </>
          ) : islandState === "attention" ? (
            <>
              {heroBot ? (
                <BotAvatar
                  agentId={heroBot.botId}
                  decorative
                  name={heroBot.name}
                  seed={heroBot.seed}
                  selected
                  size={19}
                />
              ) : (
                <IconBellRinging
                  aria-hidden
                  className="living-island-alert-ico size-3.5 shrink-0"
                />
              )}
              <span className="dyn-name working-crew-name">
                {heroBot ? heroBot.name : "待确认操作"}
              </span>
              <span
                className="dyn-badge living-island-badge"
                data-testid="living-island-badge"
              >
                {pendingCount}
              </span>
            </>
          ) : heroBot ? (
            <>
              <BotAvatar
                agentId={heroBot.botId}
                decorative
                name={heroBot.name}
                seed={heroBot.seed}
                selected
                size={19}
              />
              <span className="dyn-name working-crew-name">{heroBot.name}</span>
              <span
                aria-hidden
                className="dyn-dot living-island-presence-dot"
              />
            </>
          ) : null}
        </button>

        {/* 原地弹性放大 Vaso 玻璃控制卡（420px / r:22px / pad:15px 16px / gap:13px） */}
        <div
          aria-hidden={!expanded || undefined}
          className="dyn-expanded-view"
          data-testid="living-island-expanded"
          inert={!expanded ? true : undefined}
          ref={expandedRef}
        >
          <div className="dyn-ctrl-hero">
            <button
              className="dyn-ctrl-id"
              disabled={!heroBot}
              onClick={() => {
                if (heroBot) navigateToEntry(heroBot);
              }}
              type="button"
            >
              {heroBot ? (
                <BotAvatar
                  agentId={heroBot.botId}
                  decorative
                  expression={
                    focusedBusy
                      ? focusedBusy.expression
                      : doneEntry
                        ? "happy-squint"
                        : undefined
                  }
                  name={heroBot.name}
                  seed={heroBot.seed}
                  selected={!focusedBusy && !doneEntry}
                  size={40}
                  working={Boolean(focusedBusy)}
                />
              ) : (
                <span aria-hidden className="dyn-ctrl-alert-icon">
                  <IconBellRinging className="size-4" />
                </span>
              )}
              <div className="dyn-ctrl-meta">
                <span className="dyn-ctrl-title-row">
                  <strong className="dyn-ctrl-title">
                    {heroBot ? heroBot.name : "待确认操作"}
                  </strong>
                  <span
                    className={cn(
                      "lg-badge dyn-hero-badge",
                      focusedBusy || doneEntry || islandState === "idle"
                        ? "ok"
                        : "warn",
                    )}
                  >
                    {focusedBusy
                      ? "运行中"
                      : doneEntry
                        ? "已完成"
                        : pendingCount > 0
                          ? "待确认"
                          : "就绪"}
                  </span>
                </span>
                <span className="dyn-ctrl-sub">
                  {focusedBusy
                    ? `${focusedBusy.expressionLabel} · 运行中`
                    : doneEntry
                      ? "本轮回复已完成"
                      : pendingCount > 0
                        ? `${pendingCount} 项操作等待你的确认`
                        : "在线待命 · 随时开始对话"}
                </span>
              </div>
            </button>

            <div className="dyn-ctrl-actions">
              <button
                className="lg-btn sm lg-surface"
                data-surface="elevated"
                data-testid="living-island-collapse"
                onClick={(event) => {
                  event.stopPropagation();
                  setExpanded(false);
                }}
                type="button"
              >
                {"收起"}
              </button>
            </div>
          </div>

          {entries.length > 1 && focusedBusy ? (
            <div
              className="dyn-crew-tabs-wrap"
              data-testid="living-island-crew-rail"
            >
              <GlassTabs
                ariaLabel="并行工作伙伴切换"
                className="dyn-crew-rail"
                items={crewTabItems}
                onValueChange={(botId) => {
                  setSelectedBusyId(botId);
                }}
                tabClassName="dyn-crew-chip"
                value={focusedBusy.botId}
              />
            </div>
          ) : null}

          {entries.length > 0 && focusedBusy ? (
            <div data-testid="living-island-stop">
              <GlassSlideToConfirm
                ariaLabel={
                  entries.length > 1
                    ? "滑动停止全部后台任务"
                    : canStopFocused
                      ? `滑动停止 ${focusedBusy.name}`
                      : `滑动进入 ${focusedBusy.name} 对话`
                }
                busyLabel="正在安全停止…"
                doneLabel={
                  entries.length > 1 ? "✓ 已暂停全部伙伴" : "✓ 已停止当前任务"
                }
                idleLabel={
                  entries.length > 1
                    ? "滑动停止全部后台任务"
                    : canStopFocused
                      ? `滑动停止 ${focusedBusy.name}`
                      : `滑动进入 ${focusedBusy.name} 对话`
                }
                onConfirm={handleConfirmStop}
                variant="danger"
              />
            </div>
          ) : null}

          {entries.length === 0 && pendingCount === 0 && heroBot ? (
            <div
              className="dyn-idle-bar"
              data-testid="living-island-idle-actions"
            >
              <span className="dyn-idle-meta">
                {idleBot?.title || "当前对话伙伴 · 在线待命"}
              </span>
              <div className="dyn-idle-btns">
                <button
                  className="lg-btn sm lg-surface"
                  data-surface="elevated"
                  data-testid="living-island-enter-chat"
                  onClick={(event) => {
                    event.stopPropagation();
                    navigateToEntry(heroBot);
                  }}
                  type="button"
                >
                  {"进入对话"}
                </button>
                <button
                  className="lg-btn sm lg-surface"
                  data-surface="elevated"
                  data-testid="living-island-new-topic"
                  onClick={(event) => {
                    event.stopPropagation();
                    setExpanded(false);
                    if (
                      currentBotChat?.agentId === heroBot.botId &&
                      currentBotChat.canNewTopic
                    ) {
                      currentBotChat.newTopic();
                    } else {
                      void navigate({
                        to: "/channel/new",
                        search: { agent: heroBot.botId },
                      });
                    }
                  }}
                  type="button"
                >
                  {"新建话题"}
                </button>
              </div>
            </div>
          ) : null}

          {pendingCount > 0 ? (
            <div
              className="dyn-approval-bar"
              data-testid="living-island-approval-bar"
            >
              <div className="dyn-approval-copy">
                <span className="dyn-approval-title">{approvalTitle}</span>
                <span className="dyn-approval-desc">{approvalDesc}</span>
              </div>
              <div className="dyn-approval-btns">
                {topRequest ? (
                  <>
                    <button
                      className="dyn-act-reject"
                      data-testid="living-island-reject"
                      disabled={decideMutation.isPending}
                      onClick={(event) => {
                        event.stopPropagation();
                        decideMutation.mutate({
                          id: topRequest.id,
                          decision: "deny",
                        });
                      }}
                      type="button"
                    >
                      {"拒绝"}
                    </button>
                    <button
                      className="dyn-act-approve"
                      data-testid="living-island-approve"
                      disabled={decideMutation.isPending}
                      onClick={(event) => {
                        event.stopPropagation();
                        decideMutation.mutate({
                          id: topRequest.id,
                          decision: "allow_once",
                        });
                      }}
                      type="button"
                    >
                      {"批准"}
                    </button>
                  </>
                ) : (
                  <button
                    className="dyn-act-approve"
                    data-testid="living-island-open-approvals"
                    onClick={(event) => {
                      event.stopPropagation();
                      setExpanded(false);
                      void navigate({ to: "/approvals" });
                    }}
                    type="button"
                  >
                    {"去处理"}
                  </button>
                )}
              </div>
            </div>
          ) : null}
        </div>
      </section>
    </nav>
  );
});

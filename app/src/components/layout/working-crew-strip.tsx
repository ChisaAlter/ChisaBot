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
import {
  ACTIVE_WORKER,
  useOwnerWorkers,
} from "@/lib/conversations/workers";
import { usePendingActionCount } from "@/lib/pending-actions";
import { cn } from "@/lib/utils";

/** 单胶囊内展开横向伙伴轨时的推荐上限常量，保留导出以兼容历史引用。 */
export const WORKING_CREW_VISIBLE_LIMIT = 3;

const DONE_ISLAND_MS = 2400;
export const EXPANDED_MAX_WIDTH = 420;
const EXPANDED_MARGIN = 12;
const EXPANDED_MIN_WIDTH = 260;
const PORTRAIT_SLOT_GAP = 8;
const PORTRAIT_IDEAL_CLEARANCE = 10;
const IDLE_HEIGHT = 32;
const LIVE_HEIGHT = 32;

export type IslandPlacementInput = {
  monolithWidth: number;
  stageLeft: number;
  stageWidth: number;
  expanded: boolean;
  portrait: boolean;
  /** 竖屏模式下左侧控件组（`.glass-topbar-start`）右沿相对 `.a-monolith` 左沿的位置。 */
  startRight?: number;
  /** 竖屏模式下右侧控件组（`.glass-topbar-end`）左沿相对 `.a-monolith` 左沿的位置。 */
  endLeft?: number;
  /** 紧缩态胶囊未受限时的自然宽度（含边框余量）。 */
  naturalCompactWidth: number;
  expandedMaxWidth?: number;
};

export type IslandPlacement = {
  centerX: number;
  targetWidth: number;
  maxCompactWidth: number | null;
};

/**
 * 计算灵动岛水平中心坐标与目标宽度：
 * - 宽屏紧缩态：严格共轴于 `.a-stage` 水平 50% 中点；
 * - 竖屏紧缩态：限制在左右顶栏控件之间的安全槽内，优先保持视口中轴，不足时在安全槽内对称居中并夹紧宽度，杜绝碰撞；
 * - 展开态：居中浮于主面板之上，左右保留 12px 呼吸边。
 */
export function computeIslandPlacement({
  monolithWidth,
  stageLeft,
  stageWidth,
  expanded,
  portrait,
  startRight,
  endLeft,
  naturalCompactWidth,
  expandedMaxWidth = EXPANDED_MAX_WIDTH,
}: IslandPlacementInput): IslandPlacement {
  const stageCenterX = stageLeft + stageWidth / 2;

  if (expanded) {
    const avail = Math.max(0, monolithWidth - EXPANDED_MARGIN * 2);
    const targetWidth =
      avail >= EXPANDED_MIN_WIDTH
        ? Math.min(expandedMaxWidth, Math.floor(avail))
        : Math.floor(avail);
    if (portrait) {
      return {
        centerX: monolithWidth / 2,
        targetWidth,
        maxCompactWidth: null,
      };
    }
    const minCenter = EXPANDED_MARGIN + targetWidth / 2;
    const maxCenter = Math.max(
      minCenter,
      monolithWidth - EXPANDED_MARGIN - targetWidth / 2,
    );
    return {
      centerX: Math.min(Math.max(stageCenterX, minCenter), maxCenter),
      targetWidth,
      maxCompactWidth: null,
    };
  }

  const naturalW = Math.max(0, Math.ceil(naturalCompactWidth));
  if (
    !portrait ||
    startRight === undefined ||
    endLeft === undefined ||
    endLeft <= startRight
  ) {
    return {
      centerX: stageCenterX,
      targetWidth: naturalW,
      maxCompactWidth: null,
    };
  }

  const slotLeft = startRight + PORTRAIT_SLOT_GAP;
  const slotRight = endLeft - PORTRAIT_SLOT_GAP;
  const slotWidth = Math.max(0, Math.floor(slotRight - slotLeft));
  const targetWidth = naturalW > 0 ? Math.min(naturalW, slotWidth) : slotWidth;
  const halfW = targetWidth / 2;
  const idealLeft = stageCenterX - halfW;
  const idealRight = stageCenterX + halfW;
  const fitsIdeal =
    idealLeft >= startRight + PORTRAIT_IDEAL_CLEARANCE &&
    idealRight <= endLeft - PORTRAIT_IDEAL_CLEARANCE;

  return {
    centerX: fitsIdeal ? stageCenterX : (slotLeft + slotRight) / 2,
    targetWidth,
    maxCompactWidth: slotWidth,
  };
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

function summarizeApprovalTarget(
  action: {
    toolRef: string;
    effect: string;
    scope: string;
    target: unknown;
    args: unknown;
  },
): string {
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
  portrait = false,
}: {
  className?: string;
  portrait?: boolean;
}) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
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
  const lastBusyActivity = useBotActivity(
    lastBusy?.botId ?? doneEntry?.botId,
  );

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

  const syncIslandLayout = useCallback(() => {
    const root = rootRef.current;
    const shell = shellRef.current;
    const compact = compactRef.current;
    const expandedEl = expandedRef.current;
    if (!root || !shell || !compact || !expandedEl) return;

    const monolith = root.closest<HTMLElement>(".a-monolith");
    const stage = monolith?.querySelector<HTMLElement>(".a-stage");
    const isPortrait = portrait || monolith?.dataset.portrait === "true";

    let naturalCompactWidth = 0;
    if (!expanded) {
      compact.style.maxWidth = "none";
      const measuredW = Math.ceil(compact.scrollWidth);
      compact.style.maxWidth = "";
      naturalCompactWidth = measuredW > 0 ? measuredW + 2 : 0;
    }

    const mRect = monolith?.getBoundingClientRect();
    const sRect = stage?.getBoundingClientRect();
    if (monolith && stage && mRect && sRect && mRect.width > 0 && sRect.width > 0) {
      let startRight: number | undefined;
      let endLeft: number | undefined;
      if (isPortrait) {
        const startEl = monolith.querySelector<HTMLElement>(
          ".a-top-mobile-bar .glass-topbar-start",
        );
        const endEl = monolith.querySelector<HTMLElement>(
          ".a-top-mobile-bar .glass-topbar-end",
        );
        if (startEl && endEl) {
          const startRect = startEl.getBoundingClientRect();
          const endRect = endEl.getBoundingClientRect();
          if (endRect.left > startRect.right) {
            startRight = startRect.right - mRect.left;
            endLeft = endRect.left - mRect.left;
          }
        }
      }

      const placement = computeIslandPlacement({
        monolithWidth: mRect.width,
        stageLeft: sRect.left - mRect.left,
        stageWidth: sRect.width,
        expanded,
        portrait: isPortrait,
        startRight,
        endLeft,
        naturalCompactWidth,
      });

      root.style.left = `${placement.centerX.toFixed(1)}px`;
      if (placement.maxCompactWidth !== null) {
        root.style.setProperty("--island-max-w", `${placement.maxCompactWidth}px`);
      } else {
        root.style.removeProperty("--island-max-w");
      }

      if (expanded) {
        expandedEl.style.width = `${placement.targetWidth}px`;
        const measuredH = Math.ceil(expandedEl.scrollHeight);
        shell.style.width = `${placement.targetWidth}px`;
        shell.style.height = measuredH > 0 ? `${measuredH + 2}px` : "auto";
      } else {
        const h = islandState === "idle" ? IDLE_HEIGHT : LIVE_HEIGHT;
        shell.style.width =
          placement.targetWidth > 0 ? `${placement.targetWidth}px` : "auto";
        shell.style.height = `${h}px`;
      }
      return;
    }

    root.style.removeProperty("--island-max-w");
    if (expanded) {
      const vw =
        typeof window !== "undefined"
          ? window.innerWidth
          : EXPANDED_MAX_WIDTH + EXPANDED_MARGIN * 2;
      const targetW = Math.min(
        EXPANDED_MAX_WIDTH,
        Math.max(EXPANDED_MIN_WIDTH, vw - EXPANDED_MARGIN * 2),
      );
      expandedEl.style.width = `${targetW}px`;
      const measuredH = Math.ceil(expandedEl.scrollHeight);
      shell.style.width = `${targetW}px`;
      shell.style.height = measuredH > 0 ? `${measuredH + 2}px` : "auto";
    } else {
      const h = islandState === "idle" ? IDLE_HEIGHT : LIVE_HEIGHT;
      shell.style.width =
        naturalCompactWidth > 0 ? `${naturalCompactWidth}px` : "auto";
      shell.style.height = `${h}px`;
    }
  }, [expanded, islandState, portrait]);

  const syncIslandLayoutRef = useRef(syncIslandLayout);
  syncIslandLayoutRef.current = syncIslandLayout;

  const primaryBotId = primaryBusy?.botId ?? doneEntry?.botId ?? idleBot?.botId ?? "";
  const primaryLabel = primaryBusy?.expressionLabel ?? "";
  const entriesCount = entries.length;

  useExternalConnection(
    hasIsland ? (portrait ? "portrait" : "landscape") : false,
    () => {
      const root = rootRef.current;
      const monolith = root?.closest<HTMLElement>(".a-monolith");
      const stage = monolith?.querySelector<HTMLElement>(".a-stage");
      if (!monolith || !stage) return;

      const runSync = () => syncIslandLayoutRef.current();
      runSync();
      const rafId = window.requestAnimationFrame(runSync);

      let ro: ResizeObserver | null = null;
      if (typeof ResizeObserver !== "undefined") {
        ro = new ResizeObserver(runSync);
        ro.observe(monolith);
        ro.observe(stage);
        const startEl = monolith.querySelector<HTMLElement>(
          ".a-top-mobile-bar .glass-topbar-start",
        );
        const endEl = monolith.querySelector<HTMLElement>(
          ".a-top-mobile-bar .glass-topbar-end",
        );
        if (startEl) ro.observe(startEl);
        if (endEl) ro.observe(endEl);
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

      return () => {
        window.cancelAnimationFrame(rafId);
        ro?.disconnect();
        monolith.removeEventListener("transitionend", onTransitionEnd);
      };
    },
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: 依赖内容信号变化时重新测量目标宽高与水平避让坐标，驱动单容器平滑形变
  useLayoutEffect(() => {
    syncIslandLayout();
  }, [
    syncIslandLayout,
    primaryBotId,
    primaryLabel,
    focusedBusy?.botId,
    entriesCount,
    pendingCount,
    approvalsQuery.dataUpdatedAt,
  ]);

  useWindowEvent("resize", hasIsland ? syncIslandLayout : null);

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
      : heroBot?.name ?? "助手";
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

  const primaryActivityLabel = primaryBusy
    ? primaryBusy.activeParallelCount >= 2
      ? `${primaryBusy.activeParallelCount} 个并行任务运行中`
      : primaryBusy.expressionLabel
    : "";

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
      data-portrait={portrait ? "true" : undefined}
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
              <span aria-hidden className="dyn-dot living-island-presence-dot" />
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


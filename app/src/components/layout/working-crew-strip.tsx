import {
  IconAlertCircle,
  IconBellRinging,
  IconCheck,
  IconChevronLeft,
  IconChevronRight,
  IconPlayerStopFilled,
} from "@tabler/icons-react";
import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import {
  type CSSProperties,
  type FocusEvent,
  type MouseEvent,
  memo,
  useCallback,
  useEffect,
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
  useWindowEvent,
} from "@/hooks";
import {
  assignDistinctBusyExpressions,
  BUSY_EXPRESSION_LABELS,
  type BusyExpression,
} from "@/lib/agents/avatar-expressions";
import {
  clearBotError,
  type IslandAttentionSummary,
  type IslandSummaryKind,
  type IslandSummaryResult,
  resolveIslandSummary,
  retryBotActivity,
  stopBotActivity,
  useActiveBotIds,
  useBotActivity,
  useBotTelemetry,
  useCanRetryBot,
  useCanStopBot,
  useLastBotTelemetry,
} from "@/lib/agents/bot-activity";
import { useCurrentBotChat } from "@/lib/agents/bot-chat-context";
import { agentListQueryOptions } from "@/lib/agents/queries";
import {
  type ApprovalDecision,
  decideApproval,
  dismissPersonQuestion,
} from "@/lib/approvals";
import { latestChannelFor } from "@/lib/channels/latest";
import { channelListQueryOptions } from "@/lib/channels/queries";
import { tryClient } from "@/lib/client";
import {
  decideConfirmation,
  invalidateConfirmationRequests,
  retryConfirmation,
} from "@/lib/confirmations";
import {
  ACTIVE_WORKER,
  formatElapsed,
  useOwnerWorkers,
  WORKER_STATUS_ZH,
  type WorkerView,
  workerKeys,
  workersApi,
} from "@/lib/conversations/workers";
import {
  type PendingActionItem,
  usePendingActionsData,
} from "@/lib/pending-actions";
import { cn } from "@/lib/utils";

/** 单胶囊内展开横向伙伴轨时的推荐上限常量，保留导出以兼容历史引用。 */
export const WORKING_CREW_VISIBLE_LIMIT = 3;

export const PORTRAIT_EXPANDED_MAX_WIDTH = 392;
export const PORTRAIT_EXPANDED_MARGIN_PX = 24;
/** 竖屏常规宽度（≥380px）灵动岛两侧为拖拽热区与按钮留出的最小安全距（px）。 */
export const PORTRAIT_ISLAND_MIN_GAP_PX = 18;
/** 极窄视口（<380px）下的降级安全距（px），兼顾拖拽净空与伙伴名可读性。 */
export const PORTRAIT_ISLAND_NARROW_MIN_GAP_PX = 12;

const IDLE_HEIGHT = 32;
const LIVE_HEIGHT_DESKTOP = 38;
const LIVE_HEIGHT_PORTRAIT = 36;
const SINGLE_DESKTOP_MIN_WIDTH = 96;
const DUAL_DESKTOP_MIN_WIDTH = 128;
const DUAL_DESKTOP_MAX_WIDTH = 440;
const EXPANDED_MAX_WIDTH = 440;
const EXPANDED_MAX_HEIGHT = 520;
const DONE_RESIDENCY_MS = 3000;
const INTERRUPTED_RESIDENCY_MS = 4000;
const LEAVE_GRACE_MS = 1200;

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
  return Math.max(0, Math.floor(rightOccupiedLeft - leftOccupiedRight - 2 * gap));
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
  const prevMinWidth = compact.style.minWidth;
  const prevMaxWidth = compact.style.maxWidth;
  const prevPosition = compact.style.position;
  compact.style.width = "max-content";
  compact.style.minWidth = "0";
  compact.style.maxWidth = "none";
  compact.style.position = "static";
  const measuredW = Math.ceil(
    Math.max(compact.getBoundingClientRect().width, compact.scrollWidth),
  );
  compact.style.width = prevWidth;
  compact.style.minWidth = prevMinWidth;
  compact.style.maxWidth = prevMaxWidth;
  compact.style.position = prevPosition;
  return measuredW;
}

const ISLAND_AURAS = [
  "#60a5fa",
  "#34d399",
  "#a78bfa",
  "#fbbf24",
  "#f472b6",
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

function summarizePendingAction(
  item: PendingActionItem,
  agentNameById: Map<string, string>,
): {
  botName: string;
  originLabel: string | null;
  title: string;
  desc: string;
  attentionSummary: IslandAttentionSummary;
} {
  const botName = agentNameById.get(item.botId) ?? item.botId;
  const originLabel = item.originTaskTitle?.trim() || null;

  if (item.kind === "request") {
    const target = summarizeApprovalTarget(item.request.action);
    return {
      botName,
      originLabel,
      title: `${botName} · 等待批准`,
      desc: target,
      attentionSummary: {
        kind: "request",
        originTaskTitle: originLabel,
        target,
      },
    };
  }
  if (item.kind === "confirm") {
    const target =
      item.confirm.target?.trim() || item.confirm.title?.trim() || "敏感操作确认";
    return {
      botName,
      originLabel,
      title: `${botName} · ${item.categoryLabel}`,
      desc: target,
      attentionSummary: {
        kind: "confirm",
        categoryLabel: item.categoryLabel,
        originTaskTitle: originLabel,
        target,
      },
    };
  }
  return {
    botName,
    originLabel,
    title: `${botName} · 向你提问`,
    desc: item.question.question,
    attentionSummary: {
      kind: "question",
      originTaskTitle: originLabel,
      question: item.question.question,
    },
  };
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

type SettledSnapshot = WorkingCrewEntry & {
  workerTitle: string | null;
};

type CompactIslandContentProps = {
  islandState: IslandSummaryKind;
  layoutMode: "single" | "dual";
  heroBot: {
    botId: string;
    name: string;
    seed: string;
    expression?: BusyExpression;
  } | null;
  isBusyState: boolean;
  compactLine: string;
  extraCount: number;
  pendingCount: number;
};

function renderCompactStatusIcon(islandState: IslandSummaryKind) {
  switch (islandState) {
    case "attention":
      return (
        <IconBellRinging
          aria-hidden
          className="living-island-alert-ico size-3 shrink-0"
        />
      );
    case "error":
      return (
        <IconAlertCircle aria-hidden className="dyn-error-ico size-3 shrink-0" />
      );
    case "done":
      return (
        <IconCheck
          aria-hidden
          className="size-3 shrink-0"
          style={{ color: "var(--sem-ok, var(--sem-success))" }}
        />
      );
    case "interrupted":
      return (
        <IconPlayerStopFilled
          aria-hidden
          className="size-2.5 shrink-0 opacity-75"
        />
      );
    default:
      return null;
  }
}

function CompactIslandContent({
  islandState,
  layoutMode,
  heroBot,
  isBusyState,
  compactLine,
  extraCount,
  pendingCount,
}: CompactIslandContentProps) {
  const isIdleSingle = layoutMode === "single";
  const avatarSize = isIdleSingle ? 18 : 14;
  const avatarExpression =
    islandState === "done"
      ? "happy-squint"
      : isBusyState
        ? heroBot?.expression
        : undefined;

  const primaryRow = (
    <div className="dyn-primary-row">
      <span className="dyn-avatar-wrap">
        {heroBot ? (
          <>
            <BotAvatar
              agentId={heroBot.botId}
              decorative
              expression={avatarExpression}
              name={heroBot.name}
              seed={heroBot.seed}
              selected={isIdleSingle}
              size={avatarSize}
              working={isBusyState}
            />
            {isIdleSingle ? (
              <span
                aria-hidden
                className="dyn-avatar-dot dyn-dot living-island-presence-dot"
              />
            ) : null}
          </>
        ) : (
          <IconBellRinging
            aria-hidden
            className="living-island-alert-ico size-3.5 shrink-0"
          />
        )}
      </span>
      <span className="dyn-name working-crew-name">
        {heroBot ? heroBot.name : "待确认操作"}
      </span>
    </div>
  );

  if (isIdleSingle) {
    return primaryRow;
  }

  return (
    <>
      {primaryRow}
      <div className="dyn-status-row">
        {renderCompactStatusIcon(islandState)}
        <span className="dyn-activity working-crew-mood">{compactLine}</span>
        {extraCount > 0 ? (
          <span
            className="lg-badge dyn-multi-count"
            data-testid="working-crew-more"
          >
            {`+${extraCount}`}
          </span>
        ) : null}
        {isBusyState && pendingCount > 0 ? (
          <>
            <span aria-hidden className="dyn-status-sep" />
            <span
              className="dyn-inline-attn dyn-badge living-island-badge"
              data-testid="living-island-badge"
            >
              <span className="dyn-inline-attn-label">{"待确认 "}</span>
              {pendingCount}
            </span>
          </>
        ) : null}
      </div>
    </>
  );
}

/**
 * 顶部居中流态灵动伙伴岛（v7 G1 轻盈尺度 · 名字 + 高一维一句话 + 3 层展开增量披露）：
 * - 直接挂载于 `.a-monolith` 顶层（z-index: 65），永不被 `.a-stage { overflow: hidden }` 裁切；
 * - 紧缩态：`idle` 为 32px 单层胶囊，其余全部活跃/待确认/完成/中止/出错态为 38px 桌面 / 36px 竖屏轻盈双层（上行名字 0.0px 居中，下行 6–10 字高一维人话，底缘 1.5px 温和光丝）；
 * - 展开态：原地弹性放至桌面 `min(440px, 100vw - 32px)` / 竖屏 `min(392px, 100vw - 24px)` 三层控制卡。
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
  const pendingData = usePendingActionsData();
  const pendingCount = pendingData.totalCount;
  const { sweeping, triggerSweep } = useGlassSweep();
  const agentsQuery = useQuery({
    ...agentListQueryOptions(),
    staleTime: 60_000,
  });
  const channelsQuery = useInfiniteQuery(channelListQueryOptions());
  const ownerWorkersQuery = useOwnerWorkers(true);

  const [expanded, setExpanded] = useState(false);
  const [selectedBusyId, setSelectedBusyId] = useState<string | null>(null);
  const [lastBusy, setLastBusy] = useState<SettledSnapshot | null>(null);
  const [doneEntry, setDoneEntry] = useState<SettledSnapshot | null>(null);
  const [interruptedEntry, setInterruptedEntry] =
    useState<SettledSnapshot | null>(null);
  const [dismissedErrorKey, setDismissedErrorKey] = useState<string | null>(
    null,
  );
  const [isHovered, setIsHovered] = useState(false);
  const [isFocusWithin, setIsFocusWithin] = useState(false);
  const [approvalIdx, setApprovalIdx] = useState(0);
  const [armedSingleStop, setArmedSingleStop] = useState(false);
  const [nowTick, setNowTick] = useState(() => Date.now());

  const residencyDeadlineRef = useRef(0);
  const wasPinnedRef = useRef(false);

  const workersByBot = useMemo(() => {
    const map = new Map<string, WorkerView[]>();
    for (const worker of ownerWorkersQuery.data ?? []) {
      if (!ACTIVE_WORKER.includes(worker.status)) continue;
      if (!worker.agentId) continue;
      const list = map.get(worker.agentId) ?? [];
      list.push(worker);
      map.set(worker.agentId, list);
    }
    return map;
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

    for (const [botId, botWorkers] of workersByBot) {
      if (botWorkers.length === 0) continue;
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
        activeParallelCount: workersByBot.get(botId)?.length ?? 0,
      };
    });
  }, [activeBotIds, agentsQuery.data, channelsQuery.data, workersByBot]);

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
      topicTitle: latest?.summary?.trim() || latest?.name?.trim() || null,
      seed: profile?.avatarSeed ?? currentBotChat.agentId,
      channelId: latest?.id ?? null,
    };
  }, [agentsQuery.data, channelsQuery.data, currentBotChat]);

  const agentNameById = useMemo(
    () =>
      new Map((agentsQuery.data ?? []).map((item) => [item.id, item.name])),
    [agentsQuery.data],
  );

  const primaryBusy = entries[0] ?? null;
  const focusedBusy =
    (selectedBusyId
      ? entries.find((item) => item.botId === selectedBusyId)
      : null) ?? primaryBusy;

  const currentChatTelemetry = useBotTelemetry(currentBotChat?.agentId);
  const primaryActivity = useBotActivity(primaryBusy?.botId);
  const primaryTelemetry = useBotTelemetry(primaryBusy?.botId);
  const focusedTelemetry = useBotTelemetry(focusedBusy?.botId);
  const settledTelemetry = useLastBotTelemetry(
    doneEntry?.botId ?? interruptedEntry?.botId ?? idleBot?.botId,
  );
  const lastBusyActivity = useBotActivity(lastBusy?.botId);
  const lastBusyTelemetry = useBotTelemetry(lastBusy?.botId);

  const errorBotId =
    !primaryBusy && currentChatTelemetry?.interruptedKind === "error"
      ? (idleBot?.botId ?? currentBotChat?.agentId ?? null)
      : !primaryBusy && lastBusyTelemetry?.interruptedKind === "error"
        ? lastBusy?.botId ?? null
        : null;
  const activeErrorTelemetry =
    errorBotId === currentBotChat?.agentId
      ? currentChatTelemetry
      : errorBotId === lastBusy?.botId
        ? lastBusyTelemetry
        : null;
  const errorSignature =
    errorBotId && activeErrorTelemetry?.interruptedKind === "error"
      ? `${errorBotId}\0${activeErrorTelemetry.errorTitle ?? ""}\0${activeErrorTelemetry.errorHint ?? ""}`
      : null;
  const hasLiveError =
    Boolean(errorSignature) && errorSignature !== dismissedErrorKey;

  const primaryWorkerTitle = primaryBusy
    ? (workersByBot.get(primaryBusy.botId)?.[0]?.title ?? null)
    : null;

  // 在 effect 中维护运行 → 完成/中止切换与报错归档，避免渲染期同步 setState。
  useEffect(() => {
    if (primaryBusy) {
      setLastBusy((prev) =>
        prev?.botId === primaryBusy.botId &&
        prev.channelId === primaryBusy.channelId &&
        prev.expression === primaryBusy.expression &&
        prev.activeParallelCount === primaryBusy.activeParallelCount &&
        prev.workerTitle === primaryWorkerTitle
          ? prev
          : { ...primaryBusy, workerTitle: primaryWorkerTitle },
      );
      if (doneEntry !== null) setDoneEntry(null);
      if (interruptedEntry !== null) setInterruptedEntry(null);
      if (dismissedErrorKey !== null) setDismissedErrorKey(null);
      return;
    }

    if (lastBusy !== null) {
      const stoppedByError = lastBusyTelemetry?.interruptedKind === "error";
      const stoppedByUser =
        !stoppedByError &&
        (lastBusyActivity === "interrupted" ||
          lastBusyTelemetry?.interruptedKind === "stopped");
      if (stoppedByUser) {
        residencyDeadlineRef.current = Date.now() + INTERRUPTED_RESIDENCY_MS;
        setInterruptedEntry(lastBusy);
        setDoneEntry(null);
      } else if (!stoppedByError) {
        residencyDeadlineRef.current = Date.now() + DONE_RESIDENCY_MS;
        setDoneEntry(lastBusy);
        setInterruptedEntry(null);
      }
      setLastBusy(null);
    }
  }, [
    dismissedErrorKey,
    doneEntry,
    interruptedEntry,
    lastBusy,
    lastBusyActivity,
    lastBusyTelemetry?.interruptedKind,
    primaryBusy,
    primaryWorkerTitle,
  ]);

  // 悬停 / 聚焦 / 展开冻结 done(3000ms) 与 interrupted(4000ms) 倒计时，移出缓冲 1200ms。
  const isPinned = isHovered || isFocusWithin || expanded;
  useEffect(() => {
    if (!doneEntry && !interruptedEntry) {
      wasPinnedRef.current = false;
      return;
    }
    if (isPinned) {
      wasPinnedRef.current = true;
      return;
    }
    if (wasPinnedRef.current) {
      residencyDeadlineRef.current = Math.max(
        residencyDeadlineRef.current,
        Date.now() + LEAVE_GRACE_MS,
      );
      wasPinnedRef.current = false;
    }
    const delay = Math.max(0, residencyDeadlineRef.current - Date.now());
    const timer = window.setTimeout(() => {
      setDoneEntry(null);
      setInterruptedEntry(null);
    }, delay);
    return () => window.clearTimeout(timer);
  }, [doneEntry, interruptedEntry, isPinned]);

  // 两段轻量停止防误触确认超时自动复位
  useEffect(() => {
    if (!armedSingleStop) return;
    const timer = window.setTimeout(() => setArmedSingleStop(false), 3000);
    return () => window.clearTimeout(timer);
  }, [armedSingleStop]);

  // 展开运行态每秒刷新一次展开卡顶部已耗时显示，不触及紧缩胶囊重排
  useEffect(() => {
    if (!expanded || !primaryBusy) return;
    setNowTick(Date.now());
    const id = window.setInterval(() => setNowTick(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [expanded, primaryBusy]);

  const pendingItems = pendingData.items;
  const safeApprovalIdx =
    pendingItems.length > 0
      ? Math.min(approvalIdx, pendingItems.length - 1)
      : 0;
  const topPendingItem = pendingItems[safeApprovalIdx] ?? null;

  const fallbackAttentionBot = useMemo(() => {
    if (!topPendingItem) return null;
    const agents = agentsQuery.data ?? [];
    const channels = channelsQuery.data ?? [];
    const profile = agents.find((a) => a.id === topPendingItem.botId);
    const latest = latestChannelFor(topPendingItem.botId, channels);
    return {
      botId: topPendingItem.botId,
      name: profile?.name ?? topPendingItem.botId,
      seed: profile?.avatarSeed ?? topPendingItem.botId,
      channelId: latest?.id ?? null,
    };
  }, [agentsQuery.data, channelsQuery.data, topPendingItem]);

  const errorHeroBot = useMemo(() => {
    if (!hasLiveError || !errorBotId) return null;
    if (idleBot && idleBot.botId === errorBotId) return idleBot;
    if (lastBusy && lastBusy.botId === errorBotId) return lastBusy;
    const agents = agentsQuery.data ?? [];
    const channels = channelsQuery.data ?? [];
    const profile = agents.find((a) => a.id === errorBotId);
    const latest = latestChannelFor(errorBotId, channels);
    return {
      botId: errorBotId,
      name: profile?.name ?? errorBotId,
      seed: profile?.avatarSeed ?? errorBotId,
      channelId: latest?.id ?? null,
    };
  }, [agentsQuery.data, channelsQuery.data, errorBotId, hasLiveError, idleBot, lastBusy]);

  const heroBot =
    focusedBusy ??
    primaryBusy ??
    errorHeroBot ??
    doneEntry ??
    interruptedEntry ??
    (idleBot
      ? {
          botId: idleBot.botId,
          name: idleBot.name,
          seed: idleBot.seed,
          channelId: idleBot.channelId,
          expression: undefined,
          expressionLabel: "在线待命",
          activeParallelCount: 0,
        }
      : fallbackAttentionBot
        ? {
            ...fallbackAttentionBot,
            expression: undefined,
            expressionLabel: "待确认",
            activeParallelCount: 0,
          }
        : null);

  const canStopFocused = useCanStopBot(focusedBusy?.botId);
  const canRetryHero = useCanRetryBot(heroBot?.botId);

  const hasIsland =
    entries.length > 0 ||
    hasLiveError ||
    doneEntry !== null ||
    interruptedEntry !== null ||
    idleBot !== null ||
    pendingCount > 0;

  useEffect(() => {
    if (!hasIsland && expanded) {
      setExpanded(false);
    }
  }, [expanded, hasIsland]);

  const primaryWorkerCount = primaryBusy
    ? (workersByBot.get(primaryBusy.botId)?.length ?? 0)
    : 0;
  const extraCount = Math.max(0, entries.length - 1);

  const islandState: IslandSummaryKind = hasLiveError
    ? "error"
    : primaryBusy
      ? primaryWorkerCount >= 2 || entries.length > 1 || primaryWorkerCount === 1
        ? "parallel"
        : primaryTelemetry?.phase === "streaming"
          ? "streaming"
          : primaryTelemetry?.phase === "thinking" ||
              (!primaryTelemetry && primaryActivity === "thinking")
            ? "thinking"
            : "working"
      : doneEntry !== null
        ? "done"
        : interruptedEntry !== null
          ? "interrupted"
          : pendingCount > 0
            ? "attention"
            : "idle";

  const isBusyState =
    islandState === "thinking" ||
    islandState === "working" ||
    islandState === "streaming" ||
    islandState === "parallel";
  const layoutMode: "single" | "dual" =
    islandState === "idle" ? "single" : "dual";

  const edgeMode =
    islandState === "error"
      ? "danger"
      : islandState === "attention" || (isBusyState && pendingCount > 0)
        ? "warn"
        : islandState === "done"
          ? "done"
          : islandState === "idle" || islandState === "interrupted"
            ? "none"
            : "flow";

  const pendingCardSummary = useMemo(
    () =>
      topPendingItem
        ? summarizePendingAction(topPendingItem, agentNameById)
        : null,
    [agentNameById, topPendingItem],
  );

  const compactTelemetry = isBusyState
    ? primaryTelemetry
    : hasLiveError
      ? activeErrorTelemetry
      : settledTelemetry;

  const compactSummary = useMemo<IslandSummaryResult>(
    () =>
      resolveIslandSummary({
        kind: islandState,
        telemetry: compactTelemetry,
        workerTitle:
          primaryWorkerTitle ??
          doneEntry?.workerTitle ??
          interruptedEntry?.workerTitle ??
          null,
        activeWorkerCount: primaryWorkerCount,
        extraBusyCrewCount: extraCount,
        topAttention: pendingCardSummary?.attentionSummary ?? null,
        pendingCount,
        topicTitle: idleBot?.topicTitle ?? null,
      }),
    [
      compactTelemetry,
      doneEntry?.workerTitle,
      extraCount,
      idleBot?.topicTitle,
      interruptedEntry?.workerTitle,
      islandState,
      pendingCardSummary?.attentionSummary,
      pendingCount,
      primaryWorkerCount,
      primaryWorkerTitle,
    ],
  );

  const focusedWorkers = useMemo(
    () => (focusedBusy ? (workersByBot.get(focusedBusy.botId) ?? []) : []),
    [focusedBusy, workersByBot],
  );

  const expandedSummary = useMemo<IslandSummaryResult>(
    () =>
      focusedBusy && focusedBusy.botId !== primaryBusy?.botId
        ? resolveIslandSummary({
            kind:
              focusedWorkers.length >= 1 || entries.length > 1
                ? "parallel"
                : focusedTelemetry?.phase === "streaming"
                  ? "streaming"
                  : focusedTelemetry?.phase === "thinking"
                    ? "thinking"
                    : "working",
            telemetry: focusedTelemetry,
            workerTitle: focusedWorkers[0]?.title ?? null,
            activeWorkerCount: focusedWorkers.length,
            extraBusyCrewCount: extraCount,
            topAttention: pendingCardSummary?.attentionSummary ?? null,
            pendingCount,
            topicTitle: idleBot?.topicTitle ?? null,
          })
        : compactSummary,
    [
      compactSummary,
      entries.length,
      extraCount,
      focusedBusy,
      focusedTelemetry,
      focusedWorkers,
      idleBot?.topicTitle,
      pendingCardSummary?.attentionSummary,
      pendingCount,
      primaryBusy?.botId,
    ],
  );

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
      const margin = isPortrait ? PORTRAIT_EXPANDED_MARGIN_PX : 32;
      const vw =
        typeof window !== "undefined" ? window.innerWidth : maxW + margin;
      const targetW = Math.min(maxW, Math.max(260, vw - margin));
      const nextExpandedW = `${targetW}px`;
      if (expandedEl.style.width !== nextExpandedW) {
        expandedEl.style.width = nextExpandedW;
      }
      expandedEl.style.maxHeight = "none";
      const measuredH = Math.ceil(expandedEl.scrollHeight);
      const vh = typeof window !== "undefined" ? window.innerHeight : 800;
      const rootTop = rootRef.current
        ? Number.parseFloat(getComputedStyle(rootRef.current).top) || 0
        : 0;
      const maxExpandedH = Math.max(
        240,
        Math.min(EXPANDED_MAX_HEIGHT, vh - rootTop - 72),
      );
      expandedEl.style.maxHeight = `${maxExpandedH - 2}px`;
      const nextShellH =
        measuredH > 0
          ? `${Math.min(measuredH + 2, maxExpandedH)}px`
          : "auto";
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
      const h =
        layoutMode === "single"
          ? IDLE_HEIGHT
          : isPortrait
            ? LIVE_HEIGHT_PORTRAIT
            : LIVE_HEIGHT_DESKTOP;
      const measuredW = measureCompactNaturalWidth(compact);
      const naturalShellW = measuredW > 0 ? measuredW + 2 : 0;

      if (isPortrait) {
        const portraitBounds = monolith
          ? measurePortraitTopbarBounds(monolith)
          : null;
        const maxCompactW =
          portraitBounds && portraitBounds.maxCompactWidth > 0
            ? portraitBounds.maxCompactWidth
            : null;
        const clampedW =
          naturalShellW > 0
            ? maxCompactW !== null
              ? Math.min(naturalShellW, maxCompactW)
              : naturalShellW
            : 0;
        const nextShellW = clampedW > 0 ? `${clampedW}px` : "auto";
        const nextMaxW = maxCompactW !== null ? `${maxCompactW}px` : "";
        if (shell.style.maxWidth !== nextMaxW) shell.style.maxWidth = nextMaxW;
        if (shell.style.width !== nextShellW) shell.style.width = nextShellW;
      } else {
        const desktopMinW =
          layoutMode === "single"
            ? SINGLE_DESKTOP_MIN_WIDTH
            : DUAL_DESKTOP_MIN_WIDTH;
        const stage = monolith?.querySelector<HTMLElement>(".a-stage");
        const stageW = stage?.getBoundingClientRect().width || 0;
        const desktopMaxW =
          stageW > 0
            ? Math.max(
                desktopMinW,
                Math.min(DUAL_DESKTOP_MAX_WIDTH, Math.floor(stageW - 96)),
              )
            : DUAL_DESKTOP_MAX_WIDTH;
        const clampedW =
          naturalShellW > 0
            ? Math.min(Math.max(naturalShellW, desktopMinW), desktopMaxW)
            : desktopMinW;
        const nextMaxW = `${desktopMaxW}px`;
        const nextShellW = `${clampedW}px`;
        if (shell.style.maxWidth !== nextMaxW) shell.style.maxWidth = nextMaxW;
        if (shell.style.width !== nextShellW) shell.style.width = nextShellW;
      }

      const nextShellH = `${h}px`;
      if (shell.style.height !== nextShellH) {
        shell.style.height = nextShellH;
      }
    }
    if (shell.scrollLeft !== 0) {
      shell.scrollLeft = 0;
    }
  }, [expanded, layoutMode]);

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
    islandState,
    heroBot?.botId,
    heroBot?.name,
    compactSummary.compactLine,
    expandedSummary.expandedLine,
    focusedWorkers.length,
    entries.length,
    pendingCount,
    safeApprovalIdx,
    armedSingleStop,
  ]);

  useWindowEvent("resize", hasIsland ? measureAndMorph : null);

  const collapseExpanded = useCallback((restoreFocus = false) => {
    setExpanded(false);
    setArmedSingleStop(false);
    if (restoreFocus) {
      compactRef.current?.focus({ preventScroll: true });
      return;
    }
    const active = document.activeElement;
    if (
      active instanceof HTMLElement &&
      rootRef.current?.contains(active) &&
      typeof active.blur === "function"
    ) {
      active.blur();
      setIsFocusWithin(false);
    }
  }, []);

  useDocumentEvent(
    "keydown",
    expanded
      ? (event) => {
          if (event.key === "Escape") {
            collapseExpanded(true);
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
          collapseExpanded(false);
        }
      : null,
  );

  const invalidatePendingQueries = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: ["approvals"] });
    invalidateConfirmationRequests(queryClient);
  }, [queryClient]);

  const decideMutation = useMutation({
    mutationFn: async (vars: {
      item: PendingActionItem;
      action: "approve" | "always" | "deny" | "retry";
    }) => {
      const { item, action } = vars;
      if (item.kind === "request") {
        const decision: ApprovalDecision =
          action === "deny"
            ? "deny"
            : action === "always"
              ? "allow_always"
              : "allow_once";
        await decideApproval(item.id, decision);
        return action === "deny"
          ? "已拒绝本次操作"
          : action === "always"
            ? "已设总是允许"
            : "已批准本次操作";
      }
      if (item.kind === "confirm") {
        if (action === "retry") {
          await retryConfirmation(item.id);
          return "已重新发起确认";
        }
        await decideConfirmation(
          item.id,
          action === "deny" ? "deny" : "approve",
        );
        return action === "deny" ? "已取消本次操作" : "已确认执行";
      }
      await dismissPersonQuestion(item.id);
      return "已关闭该提问";
    },
    onSuccess: (msg) => {
      invalidatePendingQueries();
      toast.success(msg);
    },
    onError: (err) => {
      toast.error(err instanceof Error ? err.message : "操作失败，请重试");
    },
  });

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
              size={18}
              working
            />
            <span className="dyn-crew-chip-name">{entry.name}</span>
          </>
        ),
      })),
    [currentBotChat?.agentId, entries],
  );

  if (!hasIsland) return null;

  const auraSeed = heroBot?.seed ?? heroBot?.botId ?? "chisabot-attention";
  const islandStyle = {
    "--island-aura": auraForSeed(auraSeed),
  } as CSSProperties;

  const navigateToEntry = (entry: {
    botId: string;
    channelId: string | null;
  }) => {
    collapseExpanded(false);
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

  const handleConfirmBatchStop = async () => {
    if (entries.length === 0) return;
    let stoppedAny = false;
    for (const entry of entries) {
      if (stopBotActivity(entry.botId)) {
        stoppedAny = true;
      }
    }
    const activeAllWorkers = [...workersByBot.values()].flat();
    for (const worker of activeAllWorkers) {
      const resp = await tryClient(workersApi(worker.parentThreadId), {
        method: "POST",
        body: { workerId: worker.id, action: "cancel" },
      }).catch(() => null);
      if (resp?.ok) stoppedAny = true;
    }
    if (activeAllWorkers.length > 0) {
      void queryClient.invalidateQueries({ queryKey: workerKeys.owner });
    }
    if (stoppedAny) {
      collapseExpanded(false);
      return;
    }
    if (focusedBusy) {
      navigateToEntry(focusedBusy);
    }
  };

  const handleSingleStopClick = (event: MouseEvent) => {
    event.stopPropagation();
    if (!focusedBusy) return;
    if (!armedSingleStop) {
      setArmedSingleStop(true);
      return;
    }
    setArmedSingleStop(false);
    if (stopBotActivity(focusedBusy.botId)) {
      collapseExpanded(false);
      toast.success(`已停止 ${focusedBusy.name}`);
      return;
    }
    navigateToEntry(focusedBusy);
  };

  const handleHeroBlur = (event: FocusEvent<HTMLElement>) => {
    const nextTarget = event.relatedTarget as Node | null;
    if (!rootRef.current?.contains(nextTarget)) {
      setIsFocusWithin(false);
    }
  };

  const heroBadgeTone =
    islandState === "error"
      ? "danger"
      : islandState === "attention" || (isBusyState && pendingCount > 0)
        ? "warn"
        : "ok";
  const heroBadgeText =
    islandState === "error"
      ? "执行出错"
      : islandState === "interrupted"
        ? "已停止"
        : islandState === "done"
          ? "已完成"
          : isBusyState
            ? pendingCount > 0
              ? `运行 · 待确认 ${pendingCount}`
              : "运行中"
            : pendingCount > 0
              ? `待确认 ${pendingCount}`
              : "在线待命";

  const hasMultiTaskControl =
    entries.length > 1 || focusedWorkers.length >= 2;
  const elapsedMs =
    isBusyState && focusedTelemetry?.startedAt
      ? Math.max(0, nowTick - focusedTelemetry.startedAt)
      : focusedWorkers[0]?.startedAt
        ? Math.max(
            0,
            nowTick - new Date(focusedWorkers[0].startedAt).getTime(),
          )
        : null;
  const visibleSteps = focusedTelemetry?.recentSteps ?? [];

  const compactAriaLabel = isBusyState
    ? `${heroBot?.name ?? "助手"}（${compactSummary.compactLine}），点击展开更多控制`
    : islandState === "done"
      ? `${heroBot?.name ?? "助手"}（${compactSummary.compactLine}），点击查看详情`
      : islandState === "interrupted"
        ? `${heroBot?.name ?? "助手"} 已停止本轮回答，点击处理`
        : islandState === "error"
          ? `${heroBot?.name ?? "助手"} ${compactSummary.compactLine}，点击重试`
          : islandState === "attention"
            ? `${compactSummary.compactLine}，点击展开处理`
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
      onBlurCapture={handleHeroBlur}
      onFocusCapture={() => setIsFocusWithin(true)}
      onMouseEnter={() => setIsHovered(true)}
      onMouseLeave={() => setIsHovered(false)}
      ref={rootRef}
    >
      <section
        aria-label="实时活动灵动岛"
        className={cn(
          "dyn-shell living-island-main lg-surface",
          expanded && "expanded",
          sweeping && "is-sweeping",
          islandState === "done" && !expanded && "is-done-sweep",
        )}
        data-attention={pendingCount > 0 ? "true" : "false"}
        data-edge-mode={edgeMode}
        data-expanded={expanded ? "true" : "false"}
        data-layout={layoutMode}
        data-state={islandState}
        data-surface="elevated"
        data-testid="living-island-shell"
        ref={shellRef}
        style={islandStyle}
      >
        <GlassSweepOverlay />

        <button
          aria-expanded={expanded}
          aria-label={compactAriaLabel}
          className="dyn-compact-view working-crew-chip"
          data-bot-id={heroBot?.botId}
          data-expression={
            focusedBusy
              ? focusedBusy.expression
              : islandState === "done"
                ? "happy-squint"
                : undefined
          }
          data-testid={
            heroBot
              ? `working-crew-chip-${heroBot.botId}`
              : "living-island-compact"
          }
          onClick={handleCompactClick}
          ref={compactRef}
          tabIndex={expanded ? -1 : 0}
          type="button"
        >
          <CompactIslandContent
            compactLine={compactSummary.compactLine}
            extraCount={extraCount}
            heroBot={heroBot}
            islandState={islandState}
            isBusyState={isBusyState}
            layoutMode={layoutMode}
            pendingCount={pendingCount}
          />
        </button>

        <span aria-hidden className="dyn-edge-glow" />

        {/* 原地弹性放大 3 层递增控制卡 */}
        <div
          aria-hidden={!expanded || undefined}
          className="dyn-expanded-view"
          data-testid="living-island-expanded"
          inert={!expanded ? true : undefined}
          ref={expandedRef}
        >
          {/* 第 1 层：完整身份、那句话的全貌与轻量单任务停止 */}
          <div className="dyn-layer-1">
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
                      islandState === "done"
                        ? "happy-squint"
                        : focusedBusy?.expression
                    }
                    name={heroBot.name}
                    seed={heroBot.seed}
                    selected={!isBusyState && islandState !== "done"}
                    size={40}
                    working={isBusyState}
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
                    <span className={cn("lg-badge dyn-hero-badge", heroBadgeTone)}>
                      {heroBadgeText}
                    </span>
                  </span>
                  <span className="dyn-ctrl-sub">
                    {idleBot?.topicTitle
                      ? `当前话题：${idleBot.topicTitle}`
                      : heroBot
                        ? "在线待命 · 随时开始对话"
                        : `${pendingCount} 项操作等待你的确认`}
                  </span>
                </div>
              </button>

              <div className="dyn-ctrl-actions">
                {isBusyState && !hasMultiTaskControl && focusedBusy ? (
                  <div className="dyn-stop-single-row">
                    <button
                      className="dyn-stop-btn"
                      data-armed={armedSingleStop ? "true" : "false"}
                      data-testid="living-island-stop-single"
                      onClick={handleSingleStopClick}
                      type="button"
                    >
                      {armedSingleStop
                        ? "确认停止？"
                        : canStopFocused
                          ? "停止任务"
                          : "进对话"}
                    </button>
                  </div>
                ) : null}
                <button
                  className="lg-btn sm lg-surface"
                  data-surface="elevated"
                  data-testid="living-island-collapse"
                  onClick={(event) => {
                    event.stopPropagation();
                    collapseExpanded(false);
                  }}
                  type="button"
                >
                  {"收起"}
                </button>
              </div>
            </div>

            {isBusyState || islandState === "attention" ? (
              <div className="dyn-intent-card">
                <div className="dyn-intent-head">
                  <span className="dyn-intent-label">
                    {compactSummary.compactLine}
                  </span>
                  {elapsedMs !== null ? (
                    <span className="dyn-intent-elapsed">
                      {formatElapsed(elapsedMs)}
                    </span>
                  ) : null}
                </div>
                <div className="dyn-intent-text">
                  {expandedSummary.expandedLine}
                </div>
                {heroBot ? (
                  <div className="dyn-intent-actions">
                    <button
                      className="lg-btn sm lg-surface"
                      data-surface="elevated"
                      onClick={(event) => {
                        event.stopPropagation();
                        navigateToEntry(heroBot);
                      }}
                      type="button"
                    >
                      {"进入对话"}
                    </button>
                  </div>
                ) : null}
              </div>
            ) : null}

            {islandState === "done" ||
            islandState === "interrupted" ||
            islandState === "error" ? (
              <div
                className="dyn-outcome-card"
                data-outcome={islandState}
              >
                <div className="dyn-outcome-hint">
                  {expandedSummary.expandedLine}
                </div>
                <div className="dyn-intent-actions">
                  {(islandState === "interrupted" || islandState === "error") &&
                  heroBot &&
                  canRetryHero ? (
                    <button
                      className="lg-btn sm lg-surface"
                      data-surface="elevated"
                      data-testid="living-island-retry"
                      onClick={(event) => {
                        event.stopPropagation();
                        retryBotActivity(heroBot.botId);
                        setInterruptedEntry(null);
                        setDismissedErrorKey(null);
                        collapseExpanded(false);
                      }}
                      type="button"
                    >
                      {"立即重试"}
                    </button>
                  ) : null}
                  {islandState === "error" && heroBot ? (
                    <button
                      className="dyn-act-reject"
                      data-testid="living-island-dismiss-error"
                      onClick={(event) => {
                        event.stopPropagation();
                        clearBotError(heroBot.botId);
                        if (errorSignature) setDismissedErrorKey(errorSignature);
                        collapseExpanded(false);
                      }}
                      type="button"
                    >
                      {"忽略"}
                    </button>
                  ) : null}
                  {heroBot ? (
                    <button
                      className="lg-btn sm lg-surface"
                      data-surface="elevated"
                      onClick={(event) => {
                        event.stopPropagation();
                        navigateToEntry(heroBot);
                      }}
                      type="button"
                    >
                      {islandState === "done" ? "查看汇报" : "回到对话"}
                    </button>
                  ) : null}
                </div>
              </div>
            ) : null}

            {islandState === "idle" && heroBot ? (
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
                      collapseExpanded(false);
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
          </div>

          {/* 第 2 层：阶段关键脉络 / 多伙伴与并行子任务明细 + 多任务滑动安全停 */}
          {entries.length > 1 ||
          focusedWorkers.length > 0 ||
          visibleSteps.length > 0 ||
          hasMultiTaskControl ? (
            <div className="dyn-layer-2">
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

              {focusedWorkers.length > 0 ? (
                <div className="dyn-worker-list">
                  {focusedWorkers.map((worker) => (
                    <div
                      className="dyn-worker-item"
                      data-worker-status={worker.status}
                      key={worker.id}
                    >
                      <span aria-hidden className="dyn-worker-bar" />
                      <div className="dyn-worker-copy">
                        <span className="dyn-worker-title">{worker.title}</span>
                        {worker.step ? (
                          <span className="dyn-worker-step">{worker.step}</span>
                        ) : null}
                      </div>
                      <span className="dyn-worker-meta">
                        <span className="lg-badge">
                          {WORKER_STATUS_ZH[worker.status]}
                        </span>
                      </span>
                    </div>
                  ))}
                </div>
              ) : visibleSteps.length > 0 ? (
                <div className="dyn-step-timeline">
                  {visibleSteps.map((step, idx) => (
                    <div
                      className={cn(
                        "dyn-step-item",
                        idx === visibleSteps.length - 1 && "is-current",
                      )}
                      key={step}
                    >
                      <span aria-hidden className="dyn-step-dot" />
                      <span className="dyn-step-text">{step}</span>
                    </div>
                  ))}
                </div>
              ) : null}

              {hasMultiTaskControl ? (
                <div data-testid="living-island-stop">
                  <GlassSlideToConfirm
                    ariaLabel="滑动停止全部并行任务"
                    busyLabel="正在安全停止…"
                    doneLabel="✓ 已暂停全部任务"
                    idleLabel="滑动停止全部并行任务"
                    onConfirm={handleConfirmBatchStop}
                    variant="danger"
                  />
                </div>
              ) : null}
            </div>
          ) : null}

          {/* 第 3 层：三源合一待审批队列翻页与原地决策 */}
          {pendingCount > 0 ? (
            <div className="dyn-layer-3">
              <div
                className="dyn-approval-bar"
                data-testid="living-island-approval-bar"
              >
                {topPendingItem && pendingCardSummary ? (
                  <>
                    <div className="dyn-approval-head">
                      <div className="dyn-approval-head-left">
                        <span className="dyn-approval-count">
                          {`${safeApprovalIdx + 1}/${pendingItems.length}`}
                        </span>
                        {pendingCardSummary.originLabel ? (
                          <span className="dyn-approval-origin">
                            {pendingCardSummary.originLabel}
                          </span>
                        ) : null}
                      </div>
                      <div className="dyn-approval-nav">
                        <button
                          aria-label="上一条待确认"
                          className="dyn-approval-nav-btn"
                          data-testid="living-island-approval-prev"
                          disabled={pendingItems.length <= 1}
                          onClick={(event) => {
                            event.stopPropagation();
                            setApprovalIdx((idx) =>
                              idx <= 0 ? pendingItems.length - 1 : idx - 1,
                            );
                          }}
                          type="button"
                        >
                          <IconChevronLeft className="size-3.5" />
                        </button>
                        <button
                          aria-label="下一条待确认"
                          className="dyn-approval-nav-btn"
                          data-testid="living-island-approval-next"
                          disabled={pendingItems.length <= 1}
                          onClick={(event) => {
                            event.stopPropagation();
                            setApprovalIdx(
                              (idx) => (idx + 1) % pendingItems.length,
                            );
                          }}
                          type="button"
                        >
                          <IconChevronRight className="size-3.5" />
                        </button>
                      </div>
                    </div>

                    <div className="dyn-approval-copy">
                      <span className="dyn-approval-title">
                        {pendingCardSummary.title}
                      </span>
                      <span className="dyn-approval-desc">
                        {pendingCardSummary.desc}
                      </span>
                    </div>

                    <div className="dyn-approval-btns">
                      {topPendingItem.kind === "request" ? (
                        <>
                          <button
                            className="dyn-act-reject"
                            data-testid="living-island-reject"
                            disabled={decideMutation.isPending}
                            onClick={(event) => {
                              event.stopPropagation();
                              decideMutation.mutate({
                                item: topPendingItem,
                                action: "deny",
                              });
                            }}
                            type="button"
                          >
                            {"拒绝"}
                          </button>
                          <button
                            className="dyn-act-always"
                            data-testid="living-island-allow-always"
                            disabled={decideMutation.isPending}
                            onClick={(event) => {
                              event.stopPropagation();
                              decideMutation.mutate({
                                item: topPendingItem,
                                action: "always",
                              });
                            }}
                            type="button"
                          >
                            {"总是允许"}
                          </button>
                          <button
                            className="dyn-act-approve"
                            data-testid="living-island-approve"
                            disabled={decideMutation.isPending}
                            onClick={(event) => {
                              event.stopPropagation();
                              decideMutation.mutate({
                                item: topPendingItem,
                                action: "approve",
                              });
                            }}
                            type="button"
                          >
                            {"批准"}
                          </button>
                        </>
                      ) : topPendingItem.kind === "confirm" ? (
                        <>
                          <button
                            className="dyn-act-reject"
                            data-testid="living-island-reject"
                            disabled={decideMutation.isPending}
                            onClick={(event) => {
                              event.stopPropagation();
                              decideMutation.mutate({
                                item: topPendingItem,
                                action: "deny",
                              });
                            }}
                            type="button"
                          >
                            {"取消"}
                          </button>
                          <button
                            className="dyn-act-approve"
                            data-testid="living-island-approve"
                            disabled={decideMutation.isPending}
                            onClick={(event) => {
                              event.stopPropagation();
                              decideMutation.mutate({
                                item: topPendingItem,
                                action: "approve",
                              });
                            }}
                            type="button"
                          >
                            {"确认"}
                          </button>
                        </>
                      ) : (
                        <>
                          <button
                            className="dyn-act-reject"
                            data-testid="living-island-reject"
                            disabled={decideMutation.isPending}
                            onClick={(event) => {
                              event.stopPropagation();
                              decideMutation.mutate({
                                item: topPendingItem,
                                action: "deny",
                              });
                            }}
                            type="button"
                          >
                            {"关闭"}
                          </button>
                          <button
                            className="dyn-act-approve"
                            data-testid="living-island-open-approvals"
                            onClick={(event) => {
                              event.stopPropagation();
                              collapseExpanded(false);
                              void navigate({ to: "/approvals" });
                            }}
                            type="button"
                          >
                            {"去回答"}
                          </button>
                        </>
                      )}
                    </div>
                  </>
                ) : (
                  <>
                    <div className="dyn-approval-copy">
                      <span className="dyn-approval-title">
                        {`有 ${pendingCount} 项待确认操作`}
                      </span>
                      <span className="dyn-approval-desc">
                        {"点击前往待处理中心查看并确认"}
                      </span>
                    </div>
                    <div className="dyn-approval-btns">
                      <button
                        className="dyn-act-approve"
                        data-testid="living-island-open-approvals"
                        onClick={(event) => {
                          event.stopPropagation();
                          collapseExpanded(false);
                          void navigate({ to: "/approvals" });
                        }}
                        type="button"
                      >
                        {"去处理"}
                      </button>
                    </div>
                  </>
                )}
              </div>
            </div>
          ) : null}
        </div>
      </section>
    </nav>
  );
});

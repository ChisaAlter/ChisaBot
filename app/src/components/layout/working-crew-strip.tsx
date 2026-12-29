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
import { DecisionDetails } from "@/components/approvals/decision-details";
import {
  GlassSlideToConfirm,
  GlassSweepOverlay,
  type GlassTabItem,
  GlassTabs,
  useGlassSweep,
} from "@/components/ui/liquid-glass";
import { useOptionalSidebar } from "@/components/ui/sidebar";
import { toast } from "@/components/ui/toast";
import { useDocumentEvent, useExternalConnection } from "@/hooks";
import {
  assignDistinctBusyExpressions,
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
  approvalReview,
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
  type WorkerView,
  workerKeys,
  workersApi,
} from "@/lib/conversations/workers";
import { type MessageKey, useT } from "@/lib/i18n";
import {
  type PendingActionItem,
  usePendingActionsData,
} from "@/lib/pending-actions";
import { formatUserError } from "@/lib/user-error";
import { cn } from "@/lib/utils";

const WORKER_STATUS_KEYS: Record<WorkerView["status"], MessageKey> = {
  queued: "crew.workerStatus.queued",
  running: "crew.workerStatus.running",
  waiting: "crew.workerStatus.waiting",
  done: "crew.workerStatus.done",
  failed: "crew.workerStatus.failed",
  cancelled: "crew.workerStatus.cancelled",
};

const BUSY_EXPRESSION_KEYS: Record<BusyExpression, MessageKey> = {
  reading: "crew.expression.reading",
  typing: "crew.expression.typing",
  thinking: "crew.expression.thinking",
  scanning: "crew.expression.scanning",
  focused: "crew.expression.focused",
  nodding: "crew.expression.nodding",
};

/** 单胶囊内展开横向伙伴轨时的推荐上限常量，保留导出以兼容历史引用。 */
export const WORKING_CREW_VISIBLE_LIMIT = 3;

export const PORTRAIT_EXPANDED_MAX_WIDTH = 392;
export const PORTRAIT_EXPANDED_MARGIN_PX = 24;
/** 竖屏常规宽度（≥380px）灵动岛两侧为拖拽热区与按钮留出的最小安全距（px）。 */
export const PORTRAIT_ISLAND_MIN_GAP_PX = 18;
/** 极窄视口（<380px）下的降级安全距（px），兼顾拖拽净空与伙伴名可读性。 */
export const PORTRAIT_ISLAND_NARROW_MIN_GAP_PX = 12;

const DONE_RESIDENCY_MS = 3000;
const INTERRUPTED_RESIDENCY_MS = 4000;
const LEAVE_GRACE_MS = 400;
const DUAL_DESKTOP_MIN_WIDTH = 128;
const DUAL_DESKTOP_MAX_WIDTH = 440;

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

/** 展开运行态独立 1Hz 计时叶子：隔离每秒状态刷新，避免整棵 WorkingCrewStrip 重渲。 */
const IslandElapsedTimer = memo(function IslandElapsedTimer({
  startedAt,
}: {
  startedAt: number;
}) {
  const [nowTick, setNowTick] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNowTick(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);
  return (
    <span className="dyn-intent-elapsed" data-testid="living-island-elapsed">
      {formatElapsed(Math.max(0, nowTick - startedAt))}
    </span>
  );
});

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

function summarizePendingAction(
  item: PendingActionItem,
  agentNameById: Map<string, string>,
  t: (key: MessageKey, params?: Record<string, string | number>) => string,
): {
  botName: string;
  originLabel: string | null;
  title: string;
  desc: string;
  attentionSummary: IslandAttentionSummary;
} {
  const botName = agentNameById.get(item.botId) ?? t("crew.assistant");
  const originLabel = item.originTaskTitle?.trim() || null;

  if (item.kind === "request") {
    const { target, handOff, what } = approvalReview(item.request);
    return {
      botName,
      originLabel,
      title: handOff
        ? `${botName} · ${t("crew.needsYou")}`
        : `${botName} · ${t("crew.waitingApproval")} · ${what}`,
      desc: target,
      attentionSummary: {
        kind: "request",
        handOff,
        originTaskTitle: originLabel,
        target,
      },
    };
  }
  if (item.kind === "confirm") {
    const target =
      item.confirm.target?.trim() ||
      item.confirm.title?.trim() ||
      t("crew.sensitiveConfirm");
    return {
      botName,
      originLabel,
      title: `${botName} · ${item.confirm.title}`,
      desc: [item.categoryLabel, item.confirm.target]
        .filter(Boolean)
        .join(" · "),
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
    title: `${botName} · ${t("crew.askingYou")}`,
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
        <IconAlertCircle
          aria-hidden
          className="dyn-error-ico size-3 shrink-0"
        />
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
  const t = useT();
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
        {heroBot ? heroBot.name : t("crew.pendingAction")}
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
        {islandState === "error" ? null : (
          <span className="dyn-activity working-crew-mood">{compactLine}</span>
        )}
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
              <span className="dyn-inline-attn-label">
                {t("crew.pendingPrefix")}
              </span>
              {pendingCount}
            </span>
          </>
        ) : null}
      </div>
    </>
  );
}

export type WorkingCrewStripMode = "full" | "alert-only" | "attention-only";

/**
 * 顶部居中流态灵动伙伴岛（v7 G1 轻盈尺度 · 零强制回流双层架构）：
 * - 直接挂载于 `.a-monolith` 顶层，紧缩胶囊（`.dyn-compact-shell`）采用纯 CSS `fit-content` 固有宽度 + `--island-compact-max-w` 夹紧；
 * - 展开卡（`.dyn-expanded-card`）作为独立定位浮层仅通过 GPU 合成 `opacity + transform` 展开，彻底消除 `width/height` 布局过渡与同步样式强回流；
 * - `mode="alert-only"`（设置/管理页）：空闲返回 `null`，仅在有活跃运行/待审批/报错时显示精简状态胶囊。
 */
export const WorkingCrewStrip = memo(function WorkingCrewStrip({
  className,
  mode = "full",
}: {
  className?: string;
  mode?: WorkingCrewStripMode;
}) {
  const t = useT();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const sidebar = useOptionalSidebar();
  const isMobile = Boolean(sidebar?.isMobile);
  const rootRef = useRef<HTMLElement | null>(null);
  const compactShellRef = useRef<HTMLDivElement | null>(null);
  const compactRef = useRef<HTMLButtonElement | null>(null);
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
  const [errorEntry, setErrorEntry] = useState<SettledSnapshot | null>(null);
  const [dismissedErrorKey, setDismissedErrorKey] = useState<string | null>(
    null,
  );
  const [isHovered, setIsHovered] = useState(false);
  const [isFocusWithin, setIsFocusWithin] = useState(false);
  const [approvalIdx, setApprovalIdx] = useState(0);
  const [armedSingleStop, setArmedSingleStop] = useState(false);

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
        expressionLabel: t(BUSY_EXPRESSION_KEYS[expression]),
        activeParallelCount: workersByBot.get(botId)?.length ?? 0,
      };
    });
  }, [activeBotIds, agentsQuery.data, channelsQuery.data, workersByBot, t]);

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
    () => new Map((agentsQuery.data ?? []).map((item) => [item.id, item.name])),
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
  const errorEntryTelemetry = useBotTelemetry(errorEntry?.botId);

  const errorBotId =
    !primaryBusy && currentChatTelemetry?.interruptedKind === "error"
      ? (idleBot?.botId ?? currentBotChat?.agentId ?? null)
      : !primaryBusy && errorEntryTelemetry?.interruptedKind === "error"
        ? (errorEntry?.botId ?? null)
        : !primaryBusy && lastBusyTelemetry?.interruptedKind === "error"
          ? (lastBusy?.botId ?? null)
          : null;
  const activeErrorTelemetry =
    errorBotId === currentBotChat?.agentId
      ? currentChatTelemetry
      : errorBotId === errorEntry?.botId
        ? errorEntryTelemetry
        : errorBotId === lastBusy?.botId
          ? lastBusyTelemetry
          : null;
  const errorSignature =
    errorBotId && activeErrorTelemetry?.interruptedKind === "error"
      ? `${errorBotId}\0${activeErrorTelemetry.errorTitle ?? ""}\0${activeErrorTelemetry.errorHint ?? ""}`
      : null;
  // 缺少密钥时当前聊天已经提供配置入口，保留其他会话和可重试错误的提醒。
  const hasLiveError =
    Boolean(errorSignature) &&
    errorSignature !== dismissedErrorKey &&
    !(
      errorBotId === currentBotChat?.agentId &&
      activeErrorTelemetry?.needsModelSetup
    );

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
      if (errorEntry !== null) setErrorEntry(null);
      if (dismissedErrorKey !== null) setDismissedErrorKey(null);
      return;
    }

    if (lastBusy !== null) {
      const stoppedByError = lastBusyTelemetry?.interruptedKind === "error";
      const stoppedByUser =
        !stoppedByError &&
        (lastBusyActivity === "interrupted" ||
          lastBusyTelemetry?.interruptedKind === "stopped");
      if (stoppedByError) {
        setErrorEntry(lastBusy);
        setDoneEntry(null);
        setInterruptedEntry(null);
      } else if (stoppedByUser) {
        residencyDeadlineRef.current = Date.now() + INTERRUPTED_RESIDENCY_MS;
        setInterruptedEntry(lastBusy);
        setDoneEntry(null);
        setErrorEntry(null);
      } else {
        residencyDeadlineRef.current = Date.now() + DONE_RESIDENCY_MS;
        setDoneEntry(lastBusy);
        setInterruptedEntry(null);
        setErrorEntry(null);
      }
      setLastBusy(null);
      return;
    }

    if (
      errorEntry !== null &&
      errorEntryTelemetry?.interruptedKind !== "error"
    ) {
      setErrorEntry(null);
    }
  }, [
    dismissedErrorKey,
    doneEntry,
    errorEntry,
    errorEntryTelemetry?.interruptedKind,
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

  const pendingItems = pendingData.items;
  const safeApprovalIdx =
    pendingItems.length > 0
      ? Math.min(approvalIdx, pendingItems.length - 1)
      : 0;
  const topPendingItem = pendingItems[safeApprovalIdx] ?? null;
  const review =
    topPendingItem?.kind === "request"
      ? approvalReview(topPendingItem.request)
      : null;

  const fallbackAttentionBot = useMemo(() => {
    if (!topPendingItem) return null;
    const agents = agentsQuery.data ?? [];
    const channels = channelsQuery.data ?? [];
    const profile = agents.find((a) => a.id === topPendingItem.botId);
    const latest = latestChannelFor(topPendingItem.botId, channels);
    return {
      botId: topPendingItem.botId,
      name: profile?.name ?? t("crew.assistant"),
      seed: profile?.avatarSeed ?? topPendingItem.botId,
      channelId: latest?.id ?? null,
    };
  }, [agentsQuery.data, channelsQuery.data, topPendingItem, t]);

  const errorHeroBot = useMemo(() => {
    if (!hasLiveError || !errorBotId) return null;
    if (idleBot && idleBot.botId === errorBotId) return idleBot;
    if (errorEntry && errorEntry.botId === errorBotId) return errorEntry;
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
  }, [
    agentsQuery.data,
    channelsQuery.data,
    errorBotId,
    errorEntry,
    hasLiveError,
    idleBot,
    lastBusy,
  ]);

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
          expressionLabel: t("crew.onlineIdle"),
          activeParallelCount: 0,
        }
      : fallbackAttentionBot
        ? {
            ...fallbackAttentionBot,
            expression: undefined,
            expressionLabel: t("crew.pending"),
            activeParallelCount: 0,
          }
        : null);

  const canStopFocused = useCanStopBot(focusedBusy?.botId);
  const canRetryHero = useCanRetryBot(heroBot?.botId);

  // 三栏聊天在右侧展示执行过程，只有待处理事项和错误需要额外提示。
  const hasActiveAlert =
    (mode !== "attention-only" && entries.length > 0) ||
    hasLiveError ||
    pendingCount > 0;
  const hasIsland =
    mode !== "full"
      ? hasActiveAlert
      : hasActiveAlert ||
        doneEntry !== null ||
        interruptedEntry !== null ||
        idleBot !== null;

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
      ? primaryWorkerCount >= 2 ||
        entries.length > 1 ||
        primaryWorkerCount === 1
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
      ? "none"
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
        ? summarizePendingAction(topPendingItem, agentNameById, t)
        : null,
    [agentNameById, topPendingItem, t],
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

  const lastAxisRef = useRef<{ left: string; maxW: string }>({
    left: "",
    maxW: "",
  });

  // 单一几何同步函数（纯只读 + 写 CSS 变量，严禁修改/强读紧缩按钮内联 style 触发同步回流）：
  // 宽屏共轴于中央舞台 .a-stage 水平 50% 中点；竖屏实测顶带左右控件边界写入 --island-compact-max-w，展开态恒居 50%。
  const syncIslandAxis = useCallback(() => {
    const root = rootRef.current;
    if (!root) return;
    const monolith = root.closest<HTMLElement>(".a-monolith");
    if (!monolith) return;
    const isPortrait = monolith.dataset.mobile === "true";

    const commit = (nextLeft: string, nextMaxW: string) => {
      if (lastAxisRef.current.left !== nextLeft) {
        lastAxisRef.current.left = nextLeft;
        root.style.left = nextLeft;
        root.style.setProperty("--island-center-x", nextLeft);
      }
      if (lastAxisRef.current.maxW !== nextMaxW) {
        lastAxisRef.current.maxW = nextMaxW;
        if (nextMaxW) {
          root.style.setProperty("--island-compact-max-w", nextMaxW);
        } else {
          root.style.removeProperty("--island-compact-max-w");
        }
      }
    };

    if (isPortrait) {
      const bounds = measurePortraitTopbarBounds(monolith);
      const nextMaxW =
        bounds && bounds.maxCompactWidth > 0
          ? `${bounds.maxCompactWidth}px`
          : "";
      if (expanded) {
        commit("50%", nextMaxW);
        return;
      }
      if (!bounds) {
        commit("50%", nextMaxW);
        return;
      }
      const measuredPillW =
        compactShellRef.current?.getBoundingClientRect().width || 0;
      const prevMaxW = Number.parseFloat(lastAxisRef.current.maxW || "");
      const wasClampedAndWidening =
        Number.isFinite(prevMaxW) &&
        prevMaxW > 0 &&
        measuredPillW >= prevMaxW - 1 &&
        bounds.maxCompactWidth > prevMaxW;
      const effectiveW =
        wasClampedAndWidening || measuredPillW <= 0
          ? bounds.maxCompactWidth
          : bounds.maxCompactWidth > 0
            ? Math.min(measuredPillW, bounds.maxCompactWidth)
            : measuredPillW;
      const centerX = computePortraitIslandCenter({
        containerWidth: bounds.containerWidth,
        leftOccupiedRight: bounds.leftOccupiedRight,
        rightOccupiedLeft: bounds.rightOccupiedLeft,
        islandWidth: effectiveW,
        minGap: bounds.minGap,
      });
      commit(`${centerX.toFixed(1)}px`, nextMaxW);
      return;
    }

    const stage = monolith.querySelector<HTMLElement>(".a-stage");
    if (!stage) return;
    const mRect = monolith.getBoundingClientRect();
    const sRect = stage.getBoundingClientRect();
    if (!mRect.width || !sRect.width) return;
    let centerX = sRect.left - mRect.left + sRect.width / 2;
    const desktopMaxW = Math.max(
      DUAL_DESKTOP_MIN_WIDTH,
      Math.min(DUAL_DESKTOP_MAX_WIDTH, Math.floor(sRect.width - 96)),
    );
    const pageHead = monolith.querySelector<HTMLElement>(".page > .ph");
    if (pageHead) {
      const phRect = pageHead.getBoundingClientRect();
      const padRight =
        Number.parseFloat(getComputedStyle(pageHead).paddingRight) || 0;
      if (phRect.width > 0 && padRight > 0) {
        const islandW =
          compactShellRef.current?.getBoundingClientRect().width || 0;
        const stageCenterAbs = mRect.left + centerX;
        const islandLeft = stageCenterAbs - islandW / 2;
        const islandRight = stageCenterAbs + islandW / 2;
        const actionsRect = pageHead
          .querySelector<HTMLElement>(".ph-actions")
          ?.getBoundingClientRect();
        const detailRect = monolith
          .querySelector<HTMLElement>("[data-slot='detail-panel']")
          ?.getBoundingClientRect();
        const overlaps = (r: DOMRect | undefined) =>
          Boolean(
            r && r.width > 0 && islandLeft < r.right && islandRight > r.left,
          );
        if (overlaps(actionsRect) || overlaps(detailRect)) {
          const slotCenter = phRect.right - padRight / 2;
          const minCenter = phRect.left + islandW / 2;
          const maxCenter = phRect.right - islandW / 2;
          const clamped = Math.min(Math.max(slotCenter, minCenter), maxCenter);
          centerX = clamped - mRect.left;
        }
      }
    }
    commit(`${centerX.toFixed(1)}px`, `${desktopMaxW}px`);
  }, [expanded]);

  const syncIslandAxisRef = useRef(syncIslandAxis);
  syncIslandAxisRef.current = syncIslandAxis;

  // 合并为 1 个 rAF 合帧 ResizeObserver：仅监听外框/舞台（桌面）或外框/顶栏左右槽（竖屏），绝不观察灵动岛自身。
  useExternalConnection(
    hasIsland ? (isMobile ? "mobile" : "desktop") : false,
    () => {
      const root = rootRef.current;
      const monolith = root?.closest<HTMLElement>(".a-monolith");
      const stage = monolith?.querySelector<HTMLElement>(".a-stage");
      if (!monolith || (!isMobile && !stage)) return;
      const topbarStart = monolith.querySelector<HTMLElement>(
        ".a-topbar .glass-topbar-start",
      );
      const topbarEnd = monolith.querySelector<HTMLElement>(
        ".a-topbar .glass-topbar-end",
      );

      let rafId = 0;
      const scheduleSync = () => {
        if (rafId) return;
        rafId = window.requestAnimationFrame(() => {
          rafId = 0;
          syncIslandAxisRef.current();
        });
      };

      syncIslandAxisRef.current();
      scheduleSync();

      let ro: ResizeObserver | null = null;
      if (typeof ResizeObserver !== "undefined") {
        ro = new ResizeObserver(scheduleSync);
        ro.observe(monolith);
        if (isMobile) {
          if (topbarStart) ro.observe(topbarStart);
          if (topbarEnd) ro.observe(topbarEnd);
        } else if (stage) {
          ro.observe(stage);
        }
      }

      const onWindowResize = () => {
        syncIslandAxisRef.current();
      };
      window.addEventListener("resize", onWindowResize, { passive: true });

      return () => {
        if (rafId) window.cancelAnimationFrame(rafId);
        ro?.disconnect();
        window.removeEventListener("resize", onWindowResize);
      };
    },
  );

  useLayoutEffect(() => {
    if (!hasIsland) return;
    syncIslandAxis();
  }, [hasIsland, syncIslandAxis]);

  // 桌面工作台无独立顶栏时，将活跃状态同步至外壳，让顶部配置提示条避开灵动岛胶囊。
  useLayoutEffect(() => {
    if (!hasIsland) return;
    const monolith = rootRef.current?.closest<HTMLElement>(".a-monolith");
    if (!monolith) return;
    monolith.dataset.islandActive = "true";
    return () => {
      delete monolith.dataset.islandActive;
    };
  }, [hasIsland]);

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
      action: "approve" | "session" | "always" | "deny" | "retry";
    }) => {
      const { item, action } = vars;
      if (item.kind === "request") {
        const choice = approvalReview(item.request);
        const decision =
          action === "deny"
            ? "deny"
            : action === "always" && choice.canAllowAlways
              ? "allow_always"
              : action === "session" && choice.canAllowSession
                ? "allow_session"
                : action === "approve"
                  ? choice.primary
                  : null;
        if (!decision) throw new Error(t("crew.needsConfirm"));
        await decideApproval(item.id, decision);
        if (decision === "handled") return t("crew.markedHandled");
        if (decision === "allow_session") return t("crew.allowedSession");
        if (decision === "allow_always") return t("crew.allowedScope");
        return decision === "deny"
          ? t("crew.deniedAction")
          : t("crew.allowedAction");
      }
      if (item.kind === "confirm") {
        if (action === "retry") {
          await retryConfirmation(item.id);
          return t("crew.retriedConfirm");
        }
        await decideConfirmation(
          item.id,
          action === "deny" ? "deny" : "approve",
        );
        return action === "deny"
          ? t("crew.cancelledAction")
          : t("crew.confirmedAction");
      }
      await dismissPersonQuestion(item.id);
      return t("crew.closedQuestion");
    },
    onSuccess: (msg) => {
      invalidatePendingQueries();
      toast.success(msg);
    },
    onError: (err) => {
      toast.error(formatUserError(err, t("crew.decisionSaveFailed")));
      invalidatePendingQueries();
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

  const singleFocusedWorker =
    focusedWorkers.length === 1 ? (focusedWorkers[0] ?? null) : null;
  const canStopSingle = canStopFocused || singleFocusedWorker !== null;

  const handleSingleStopClick = async (event: MouseEvent) => {
    event.stopPropagation();
    if (!focusedBusy) return;
    if (!canStopSingle) {
      setArmedSingleStop(false);
      navigateToEntry(focusedBusy);
      return;
    }
    if (!armedSingleStop) {
      setArmedSingleStop(true);
      return;
    }
    setArmedSingleStop(false);
    let stopped = canStopFocused ? stopBotActivity(focusedBusy.botId) : false;
    if (singleFocusedWorker) {
      const resp = await tryClient(
        workersApi(singleFocusedWorker.parentThreadId),
        {
          method: "POST",
          body: { workerId: singleFocusedWorker.id, action: "cancel" },
        },
      ).catch(() => null);
      if (resp?.ok) {
        stopped = true;
        void queryClient.invalidateQueries({ queryKey: workerKeys.owner });
      }
    }
    if (stopped) {
      collapseExpanded(false);
      toast.success(t("crew.stoppedBot", { name: focusedBusy.name }));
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
      ? ""
      : islandState === "attention" || (isBusyState && pendingCount > 0)
        ? "warn"
        : "ok";
  const heroBadgeText =
    islandState === "error"
      ? t("crew.stateError")
      : islandState === "interrupted"
        ? t("crew.stateStopped")
        : islandState === "done"
          ? t("crew.stateDone")
          : isBusyState
            ? pendingCount > 0
              ? t("crew.stateRunningPending", { count: pendingCount })
              : t("crew.stateRunning")
            : pendingCount > 0
              ? t("crew.statePending", { count: pendingCount })
              : t("crew.onlineIdle");

  const hasMultiTaskControl = entries.length > 1 || focusedWorkers.length >= 2;
  const elapsedStartedAt =
    isBusyState && focusedTelemetry?.startedAt
      ? focusedTelemetry.startedAt
      : focusedWorkers[0]?.startedAt
        ? new Date(focusedWorkers[0].startedAt).getTime()
        : null;
  const visibleSteps = focusedTelemetry?.recentSteps ?? [];

  const heroName = heroBot?.name ?? t("crew.assistant");
  const compactAriaLabel = isBusyState
    ? t("crew.ariaBusy", { name: heroName, line: compactSummary.compactLine })
    : islandState === "done"
      ? t("crew.ariaDone", { name: heroName, line: compactSummary.compactLine })
      : islandState === "interrupted"
        ? t("crew.ariaInterrupted", { name: heroName })
        : islandState === "error"
          ? t("crew.ariaError", {
              name: heroName,
              line: compactSummary.compactLine,
            })
          : islandState === "attention"
            ? t("crew.ariaAttention", { line: compactSummary.compactLine })
            : t("crew.ariaIdle", { name: heroName });

  return (
    <nav
      aria-label={t("crew.navAria")}
      className={cn(
        "working-crew-strip island-mount",
        expanded && "expanded",
        className,
      )}
      data-expanded={expanded ? "true" : "false"}
      data-island-state={islandState}
      data-mode={mode}
      data-surface="bare"
      data-testid="working-crew-strip"
      onBlurCapture={handleHeroBlur}
      onFocusCapture={() => setIsFocusWithin(true)}
      onMouseEnter={() => setIsHovered(true)}
      onMouseLeave={() => setIsHovered(false)}
      ref={rootRef}
    >
      <section
        aria-label={t("crew.liveAria")}
        className={cn(
          "dyn-shell living-island-main",
          expanded && "expanded",
          sweeping && "is-sweeping",
          islandState === "done" && !expanded && "is-done-sweep",
        )}
        data-attention={pendingCount > 0 ? "true" : "false"}
        data-edge-mode={edgeMode}
        data-expanded={expanded ? "true" : "false"}
        data-layout={layoutMode}
        data-state={islandState}
        data-surface="bare"
        data-testid="living-island-shell"
        style={islandStyle}
      >
        <div
          className="dyn-compact-shell lg-surface"
          data-backdrop-isolated={expanded ? undefined : ""}
          data-surface={expanded ? "bare" : "elevated"}
          ref={compactShellRef}
        >
          {expanded ? null : (
            <span aria-hidden="true" className="glass-backdrop" />
          )}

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
        </div>

        {/* 独立定位 GPU 合成 3 层控制卡（opacity + transform 展开，零 width/height 回流） */}
        <div
          aria-hidden={!expanded || undefined}
          className="dyn-expanded-card dyn-expanded-view lg-surface"
          data-surface={expanded ? "elevated" : "bare"}
          data-testid="living-island-expanded"
          inert={!expanded ? true : undefined}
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
                      {heroBot ? heroBot.name : t("crew.pendingAction")}
                    </strong>
                    <span
                      className={cn("lg-badge dyn-hero-badge", heroBadgeTone)}
                    >
                      {heroBadgeText}
                    </span>
                  </span>
                  <span className="dyn-ctrl-sub">
                    {islandState === "attention"
                      ? t("crew.approvalProgress", {
                          current: safeApprovalIdx + 1,
                          total: pendingCount,
                        })
                      : idleBot?.topicTitle
                        ? t("crew.currentTopic", { topic: idleBot.topicTitle })
                        : heroBot
                          ? islandState === "idle"
                            ? t("crew.idleReady")
                            : expandedSummary.compactLine
                          : t("crew.pendingCount", { count: pendingCount })}
                  </span>
                </div>
              </button>

              <div className="dyn-ctrl-actions">
                {isBusyState && !hasMultiTaskControl && focusedBusy ? (
                  <div className="dyn-stop-single-row">
                    <button
                      className="dyn-stop-btn"
                      data-armed={
                        armedSingleStop && canStopSingle ? "true" : "false"
                      }
                      data-testid="living-island-stop-single"
                      onClick={(event) => void handleSingleStopClick(event)}
                      type="button"
                    >
                      {armedSingleStop && canStopSingle
                        ? t("crew.confirmStop")
                        : canStopSingle
                          ? t("crew.stopTask")
                          : t("crew.enterChat")}
                    </button>
                  </div>
                ) : null}
                <button
                  className="lg-btn sm lg-surface"
                  data-surface="control"
                  data-testid="living-island-collapse"
                  onClick={(event) => {
                    event.stopPropagation();
                    collapseExpanded(false);
                  }}
                  type="button"
                >
                  {t("crew.collapse")}
                </button>
              </div>
            </div>

            {isBusyState || islandState === "attention" ? (
              <div className="dyn-intent-card">
                <div className="dyn-intent-head">
                  <span className="dyn-intent-label">
                    {expandedSummary.compactLine}
                  </span>
                  {expanded &&
                  elapsedStartedAt !== null &&
                  Number.isFinite(elapsedStartedAt) ? (
                    <IslandElapsedTimer startedAt={elapsedStartedAt} />
                  ) : null}
                </div>
                <div className="dyn-intent-text">
                  {expandedSummary.expandedLine}
                </div>
                {heroBot ? (
                  <div className="dyn-intent-actions">
                    <button
                      className="lg-btn sm lg-surface"
                      data-surface="control"
                      onClick={(event) => {
                        event.stopPropagation();
                        navigateToEntry(heroBot);
                      }}
                      type="button"
                    >
                      {t("crew.enterChatFull")}
                    </button>
                  </div>
                ) : null}
              </div>
            ) : null}

            {islandState === "done" ||
            islandState === "interrupted" ||
            islandState === "error" ? (
              <div className="dyn-outcome-card" data-outcome={islandState}>
                <div className="dyn-outcome-hint">
                  {expandedSummary.expandedLine}
                </div>
                <div className="dyn-intent-actions">
                  {(islandState === "interrupted" || islandState === "error") &&
                  heroBot &&
                  canRetryHero ? (
                    <button
                      className="lg-btn sm lg-surface"
                      data-surface="control"
                      data-testid="living-island-retry"
                      onClick={(event) => {
                        event.stopPropagation();
                        retryBotActivity(heroBot.botId);
                        setInterruptedEntry(null);
                        setErrorEntry(null);
                        setDismissedErrorKey(null);
                        collapseExpanded(false);
                      }}
                      type="button"
                    >
                      {t("crew.retryNow")}
                    </button>
                  ) : null}
                  {islandState === "error" && heroBot ? (
                    <button
                      className="dyn-act-reject"
                      data-testid="living-island-dismiss-error"
                      onClick={(event) => {
                        event.stopPropagation();
                        clearBotError(heroBot.botId);
                        setErrorEntry(null);
                        if (errorSignature)
                          setDismissedErrorKey(errorSignature);
                        collapseExpanded(false);
                      }}
                      type="button"
                    >
                      {t("crew.ignore")}
                    </button>
                  ) : null}
                  {heroBot ? (
                    <button
                      className="lg-btn sm lg-surface"
                      data-surface="control"
                      onClick={(event) => {
                        event.stopPropagation();
                        navigateToEntry(heroBot);
                      }}
                      type="button"
                    >
                      {islandState === "done"
                        ? t("crew.viewReport")
                        : t("crew.backToChat")}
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
                  {idleBot?.title || t("crew.currentPartnerIdle")}
                </span>
                <div className="dyn-idle-btns">
                  <button
                    className="lg-btn sm lg-surface"
                    data-surface="control"
                    data-testid="living-island-enter-chat"
                    onClick={(event) => {
                      event.stopPropagation();
                      navigateToEntry(heroBot);
                    }}
                    type="button"
                  >
                    {t("crew.enterChatFull")}
                  </button>
                  <button
                    className="lg-btn sm lg-surface"
                    data-surface="control"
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
                    {t("crew.newTopic")}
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
                    ariaLabel={t("crew.parallelSwitchAria")}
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
                          {t(WORKER_STATUS_KEYS[worker.status])}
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
                    ariaLabel={t("crew.slideStopAria")}
                    busyLabel={t("crew.slideStopBusy")}
                    doneLabel={t("crew.slideStopDone")}
                    idleLabel={t("crew.slideStopIdle")}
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
                          aria-label={t("crew.prevPendingAria")}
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
                          aria-label={t("crew.nextPendingAria")}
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
                      <DecisionDetails
                        details={
                          topPendingItem.kind === "confirm"
                            ? topPendingItem.confirm.details
                            : review?.details
                        }
                      />
                    </div>

                    <div className="dyn-approval-btns">
                      {topPendingItem.kind !== "question" ? (
                        <>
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
                            {review?.primaryLabel ?? t("crew.confirm")}
                          </button>
                          {review?.canAllowSession ? (
                            <button
                              className="dyn-act-always"
                              data-testid="living-island-allow-session"
                              disabled={decideMutation.isPending}
                              onClick={(event) => {
                                event.stopPropagation();
                                decideMutation.mutate({
                                  item: topPendingItem,
                                  action: "session",
                                });
                              }}
                              type="button"
                            >
                              {t("crew.allowSession")}
                            </button>
                          ) : null}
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
                            {review?.denyLabel ?? t("crew.cancel")}
                          </button>
                          {review?.canAllowAlways ? (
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
                              {t("crew.allowAlways")}
                            </button>
                          ) : null}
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
                            {t("crew.close")}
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
                            {t("crew.goAnswer")}
                          </button>
                        </>
                      )}
                    </div>
                  </>
                ) : (
                  <>
                    <div className="dyn-approval-copy">
                      <span className="dyn-approval-title">
                        {t("crew.pendingActionsCount", { count: pendingCount })}
                      </span>
                      <span className="dyn-approval-desc">
                        {t("crew.goPendingCenter")}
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
                        {t("crew.goHandle")}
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

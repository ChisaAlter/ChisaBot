import {
  IconArrowRight,
  IconBellRinging,
  IconChevronDown,
  IconDeviceDesktop,
} from "@tabler/icons-react";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import {
  type CSSProperties,
  type MouseEvent,
  memo,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { BotAvatar } from "@/components/agents/bot-avatar";
import { PresenceItem, PresenceList } from "@/components/ui/presence";
import { useDocumentEvent, useTimeout } from "@/hooks";
import {
  assignDistinctBusyExpressions,
  BUSY_EXPRESSION_LABELS,
  type BusyExpression,
} from "@/lib/agents/avatar-expressions";
import { useActiveBotIds, useBotActivity } from "@/lib/agents/bot-activity";
import { useCurrentBotChat } from "@/lib/agents/bot-chat-context";
import { agentListQueryOptions } from "@/lib/agents/queries";
import { latestChannelFor } from "@/lib/channels/latest";
import { channelListQueryOptions } from "@/lib/channels/queries";
import { usePendingActionCount } from "@/lib/pending-actions";
import { cn } from "@/lib/utils";

/** 顶栏同屏最多直接展开的忙碌 Bot 数量（主岛 + 2 分身气泡 + `+N` 在宽中屏 560px 内均可完整展示不挤扁），超出折叠为 `+N` 提示胶囊。 */
export const WORKING_CREW_VISIBLE_LIMIT = 3;

const DONE_ISLAND_MS = 2400;

const ISLAND_AURAS = [
  "rgba(96, 165, 250, 0.38)",
  "rgba(52, 211, 153, 0.34)",
  "rgba(167, 139, 250, 0.34)",
  "rgba(251, 146, 60, 0.34)",
  "rgba(244, 114, 182, 0.32)",
] as const;

function auraForSeed(seed: string): string {
  let hash = 0;
  for (let i = 0; i < seed.length; i += 1) {
    hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  }
  return ISLAND_AURAS[hash % ISLAND_AURAS.length] ?? ISLAND_AURAS[0];
}

export type WorkingCrewEntry = {
  botId: string;
  name: string;
  seed: string;
  channelId: string | null;
  expression: BusyExpression;
  expressionLabel: string;
};

type IslandState = "live" | "done" | "attention" | "idle";

/**
 * 顶部居中灵动伙伴岛（DESIGN.md §169，演化自 WorkingCrewStrip）：
 * - 有 Bot 在思考或执行工具时：主岛呈现聚焦伙伴 + 互异微表情果冻形变 + 轻柔声波，
 *   多 Bot 并行时分离出圆形分身气泡（最多展示 3 个，`+N` 溢出收纳）；
 * - 本轮正常完成后短暂停留 2.4 秒欢呼完成态（`happy-squint`）；中断停止则直接回落；
 * - 正在查看某个 Bot 对话且全员待命时，收敛为轻量在线陪伴胶囊；若有待确认请求则提示橙点；
 * - 点击展开悬浮伙伴详情卡，直接查看实时进度或跳转对话；绝不在顶岛塞入模型 / 权限等输入设置。
 */
export const WorkingCrewStrip = memo(function WorkingCrewStrip({
  className,
}: {
  className?: string;
}) {
  const navigate = useNavigate();
  const rootRef = useRef<HTMLElement | null>(null);
  const popoverRef = useRef<HTMLElement | null>(null);
  const activeBotIds = useActiveBotIds();
  const currentBotChat = useCurrentBotChat();
  const pendingCount = usePendingActionCount();
  const agentsQuery = useQuery({
    ...agentListQueryOptions(),
    staleTime: 60_000,
  });
  const channelsQuery = useInfiniteQuery(channelListQueryOptions());

  const [expanded, setExpanded] = useState(false);
  const [lastBusy, setLastBusy] = useState<WorkingCrewEntry | null>(null);
  const [doneEntry, setDoneEntry] = useState<WorkingCrewEntry | null>(null);
  const [doneEpoch, setDoneEpoch] = useState(0);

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
      };
    });
  }, [activeBotIds, agentsQuery.data, channelsQuery.data]);

  const primaryBusy = entries[0] ?? null;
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
      name: profile?.name ?? currentBotChat.fallbackName ?? currentBotChat.agentId,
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
          if (
            target &&
            (rootRef.current?.contains(target) ||
              popoverRef.current?.contains(target))
          ) {
            return;
          }
          setExpanded(false);
        }
      : null,
  );

  if (!hasIsland) return null;

  const islandState: IslandState =
    entries.length > 0
      ? "live"
      : doneEntry !== null
        ? "done"
        : idleBot !== null
          ? pendingCount > 0
            ? "attention"
            : "idle"
          : "attention";

  const heroBot =
    primaryBusy ??
    doneEntry ??
    (idleBot
      ? {
          botId: idleBot.botId,
          name: idleBot.name,
          seed: idleBot.seed,
          channelId: idleBot.channelId,
          expression: undefined,
          expressionLabel:
            pendingCount > 0 ? `${pendingCount} 项待确认` : "在线陪伴",
        }
      : null);

  const auraSeed = heroBot?.seed ?? heroBot?.botId ?? "chisabot-attention";
  const islandStyle = {
    "--island-aura": auraForSeed(auraSeed),
  } as CSSProperties;

  const shownSplits =
    entries.length > 1
      ? entries.slice(1, WORKING_CREW_VISIBLE_LIMIT)
      : [];
  const overflow = entries.slice(WORKING_CREW_VISIBLE_LIMIT);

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

  const toggleExpanded = (event: MouseEvent) => {
    event.stopPropagation();
    setExpanded((prev) => !prev);
  };

  const primaryMoodText = primaryBusy
    ? primaryBusy.expressionLabel
    : doneEntry
      ? "已完成"
      : pendingCount > 0
        ? `${pendingCount} 项待确认`
        : "在线陪伴";

  return (
    <nav
      aria-label="正在工作的机器人"
      className={cn("working-crew-strip ch-content-enter relative", className)}
      data-expanded={expanded ? "true" : undefined}
      data-island-state={islandState}
      data-surface="bare"
      data-testid="working-crew-strip"
      ref={rootRef}
    >
      <div className="living-island-dock">
        <div
          className="living-island-main"
          data-state={islandState}
          style={islandStyle}
        >
          {primaryBusy ? (
            <div className="living-island-main-inner">
              <PresenceList>
                <PresenceItem
                  className="working-crew-presence"
                  key={primaryBusy.botId}
                  layoutKey={0}
                >
                  <button
                    aria-label={`${primaryBusy.name}（${primaryBusy.expressionLabel}），点击直达对话或查看详情`}
                    className="working-crew-chip living-island-primary ch-press"
                    data-bot-id={primaryBusy.botId}
                    data-expression={primaryBusy.expression}
                    data-testid={`working-crew-chip-${primaryBusy.botId}`}
                    onClick={(event) => {
                      if (currentBotChat?.agentId === primaryBusy.botId) {
                        toggleExpanded(event);
                      } else {
                        navigateToEntry(primaryBusy);
                      }
                    }}
                    title={`${primaryBusy.name} · ${primaryBusy.expressionLabel}`}
                    type="button"
                  >
                    <BotAvatar
                      agentId={primaryBusy.botId}
                      decorative
                      expression={primaryBusy.expression}
                      name={primaryBusy.name}
                      seed={primaryBusy.seed}
                      size={22}
                      working
                    />
                    <span className="working-crew-name">
                      {primaryBusy.name}
                    </span>
                    <span className="working-crew-mood">
                      {primaryBusy.expressionLabel}
                    </span>
                    <span aria-hidden className="living-island-wave">
                      <span />
                      <span />
                      <span />
                    </span>
                  </button>
                </PresenceItem>
              </PresenceList>
            </div>
          ) : doneEntry ? (
            <button
              aria-label={`${doneEntry.name} 已完成本轮回复`}
              className="working-crew-chip living-island-primary ch-press"
              data-bot-id={doneEntry.botId}
              data-expression="happy-squint"
              data-testid={`working-crew-chip-${doneEntry.botId}`}
              onClick={toggleExpanded}
              title={`${doneEntry.name} · 已完成`}
              type="button"
            >
              <BotAvatar
                agentId={doneEntry.botId}
                decorative
                expression="happy-squint"
                name={doneEntry.name}
                seed={doneEntry.seed}
                selected
                size={22}
              />
              <span className="working-crew-name">{doneEntry.name}</span>
              <span className="working-crew-mood">{"已完成"}</span>
            </button>
          ) : heroBot ? (
            <button
              aria-expanded={expanded}
              aria-label={`${heroBot.name}（${primaryMoodText}），点击展开伙伴面板`}
              className="working-crew-chip living-island-primary ch-press"
              data-bot-id={heroBot.botId}
              onClick={toggleExpanded}
              title={`${heroBot.name} · ${primaryMoodText}`}
              type="button"
            >
              <BotAvatar
                agentId={heroBot.botId}
                decorative
                name={heroBot.name}
                seed={heroBot.seed}
                selected
                size={20}
              />
              <span className="working-crew-name">{heroBot.name}</span>
              <span className="working-crew-mood">{primaryMoodText}</span>
              {pendingCount > 0 ? (
                <span className="living-island-badge" data-testid="living-island-badge">
                  {pendingCount}
                </span>
              ) : (
                <span aria-hidden className="living-island-presence-dot" />
              )}
            </button>
          ) : (
            <button
              aria-expanded={expanded}
              aria-label={`有 ${pendingCount} 项待确认请求，点击查看`}
              className="working-crew-chip living-island-primary ch-press"
              onClick={toggleExpanded}
              type="button"
            >
              <IconBellRinging
                aria-hidden
                className="living-island-alert-ico size-3.5 shrink-0"
              />
              <span className="working-crew-name">{"待处理确认"}</span>
              <span className="living-island-badge" data-testid="living-island-badge">
                {pendingCount}
              </span>
            </button>
          )}

          <button
            aria-controls={expanded ? "living-island-popover" : undefined}
            aria-expanded={expanded}
            aria-label={expanded ? "收起伙伴灵动岛详情" : "展开伙伴灵动岛详情"}
            className="living-island-expand-btn ch-press"
            data-testid="living-island-expand"
            onClick={toggleExpanded}
            title={expanded ? "收起" : "查看详情"}
            type="button"
          >
            <IconChevronDown aria-hidden className="living-island-chev size-3.5" />
          </button>
        </div>

        {shownSplits.length > 0 ? (
          <PresenceList>
            {shownSplits.map((entry, index) => (
              <PresenceItem
                className="working-crew-presence"
                key={entry.botId}
                layoutKey={index + 1}
              >
                <button
                  aria-label={`${entry.name}（${entry.expressionLabel}），点击直达对话`}
                  className="working-crew-chip living-island-split ch-press"
                  data-bot-id={entry.botId}
                  data-expression={entry.expression}
                  data-testid={`working-crew-chip-${entry.botId}`}
                  onClick={() => navigateToEntry(entry)}
                  title={`${entry.name} · ${entry.expressionLabel}`}
                  type="button"
                >
                  <BotAvatar
                    agentId={entry.botId}
                    decorative
                    expression={entry.expression}
                    name={entry.name}
                    seed={entry.seed}
                    size={22}
                    working
                  />
                  <span className="sr-only">
                    <span className="working-crew-name">{entry.name}</span>
                    <span className="working-crew-mood">
                      {entry.expressionLabel}
                    </span>
                  </span>
                </button>
              </PresenceItem>
            ))}
          </PresenceList>
        ) : null}

        {overflow.length > 0 ? (
          <button
            aria-label={`展开查看全部 ${entries.length} 个正在工作的机器人`}
            className="working-crew-more ch-content-enter ch-press"
            data-testid="working-crew-more"
            onClick={toggleExpanded}
            title={overflow
              .map((item) => `${item.name} · ${item.expressionLabel}`)
              .join("\n")}
            type="button"
          >
            {`+${overflow.length}`}
            <span className="sr-only">
              {`（还有 ${overflow.length} 个机器人正在工作：${overflow.map((item) => item.name).join("、")}）`}
            </span>
          </button>
        ) : null}
      </div>

      {expanded && typeof document !== "undefined"
        ? createPortal(
            <section
              aria-label="灵动伙伴岛详情"
              className="living-island-popover"
              data-surface="elevated"
              data-testid="living-island-popover"
              id="living-island-popover"
              ref={popoverRef}
            >
          <div className="living-island-hero" style={islandStyle}>
            <div className="living-island-hero-id">
              {heroBot ? (
                <BotAvatar
                  agentId={heroBot.botId}
                  decorative
                  expression={
                    primaryBusy
                      ? primaryBusy.expression
                      : doneEntry
                        ? "happy-squint"
                        : undefined
                  }
                  name={heroBot.name}
                  seed={heroBot.seed}
                  selected={!primaryBusy && !doneEntry}
                  size={38}
                  working={Boolean(primaryBusy)}
                />
              ) : (
                <span className="living-island-hero-alert" aria-hidden>
                  <IconBellRinging className="size-4" />
                </span>
              )}
              <div className="living-island-hero-meta">
                <div className="living-island-hero-title">
                  {heroBot ? heroBot.name : "待处理确认"}
                </div>
                <div className="living-island-hero-sub">
                  {primaryBusy
                    ? `正在运行 · ${primaryBusy.expressionLabel}`
                    : doneEntry
                      ? "已完成本轮回复"
                      : pendingCount > 0
                        ? `随时待命 · ${pendingCount} 项待确认`
                        : "随时待命 · 在线陪伴"}
                </div>
              </div>
            </div>

            {currentBotChat?.canComputer ? (
              <button
                className="living-island-pill-act ch-press"
                onClick={() => {
                  currentBotChat.toggleComputer();
                  setExpanded(false);
                }}
                type="button"
              >
                <IconDeviceDesktop aria-hidden className="size-3.5" />
                <span>
                  {currentBotChat.computerOpen ? "收起电脑" : "查看电脑"}
                </span>
              </button>
            ) : null}
          </div>

          {entries.length > 0 ? (
            <div className="living-island-section">
              <div className="living-island-sec-head">
                <span>{"并行协作伙伴"}</span>
                <span>{`${entries.length} 位活跃`}</span>
              </div>
              <div className="living-island-rows">
                {entries.map((entry) => (
                  <button
                    className="living-island-row"
                    data-current={
                      currentBotChat?.agentId === entry.botId
                        ? "true"
                        : undefined
                    }
                    key={entry.botId}
                    onClick={() => navigateToEntry(entry)}
                    type="button"
                  >
                    <BotAvatar
                      agentId={entry.botId}
                      decorative
                      expression={entry.expression}
                      name={entry.name}
                      seed={entry.seed}
                      size={24}
                      working
                    />
                    <span className="living-island-row-info">
                      <span className="living-island-row-name">
                        {entry.name}
                      </span>
                      <span className="living-island-row-sub">
                        {entry.expressionLabel}
                      </span>
                    </span>
                    <IconArrowRight
                      aria-hidden
                      className="living-island-row-arrow size-3.5 shrink-0"
                    />
                  </button>
                ))}
              </div>
            </div>
          ) : doneEntry ? (
            <div className="living-island-section">
              <div className="living-island-rows">
                <button
                  className="living-island-row"
                  onClick={() => navigateToEntry(doneEntry)}
                  type="button"
                >
                  <BotAvatar
                    agentId={doneEntry.botId}
                    decorative
                    expression="happy-squint"
                    name={doneEntry.name}
                    seed={doneEntry.seed}
                    selected
                    size={24}
                  />
                  <span className="living-island-row-info">
                    <span className="living-island-row-name">
                      {doneEntry.name}
                    </span>
                    <span className="living-island-row-sub">
                      {"刚刚完成本轮回答"}
                    </span>
                  </span>
                  <IconArrowRight
                    aria-hidden
                    className="living-island-row-arrow size-3.5 shrink-0"
                  />
                </button>
              </div>
            </div>
          ) : null}

          {pendingCount > 0 ? (
            <div className="living-island-section">
              <div className="living-island-rows">
                <button
                  className="living-island-row is-attention"
                  onClick={() => {
                    setExpanded(false);
                    void navigate({ to: "/approvals" });
                  }}
                  type="button"
                >
                  <span aria-hidden className="living-island-row-dot" />
                  <span className="living-island-row-info">
                    <span className="living-island-row-name">
                      {`${pendingCount} 项待确认请求`}
                    </span>
                    <span className="living-island-row-sub">
                      {"前往待处理中心查看审批或提问"}
                    </span>
                  </span>
                  <IconArrowRight
                    aria-hidden
                    className="living-island-row-arrow size-3.5 shrink-0"
                  />
                </button>
              </div>
            </div>
          ) : null}

          {entries.length === 0 && !doneEntry && pendingCount === 0 && idleBot ? (
            <div className="living-island-foot">
              <span>{"点击下方输入栏随时开始对话，模型与权限在展开栏中设置"}</span>
            </div>
          ) : null}
        </section>,
            document.body,
          )
        : null}
    </nav>
  );
});


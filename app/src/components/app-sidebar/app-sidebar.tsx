import {
  IconArrowsExchange,
  IconDeviceDesktop,
  IconDots,
  IconLayoutDashboard,
  IconLayoutSidebarLeftExpand,
  IconPin,
  IconPinnedOff,
  IconPlayerPause,
  IconPlus,
  IconRefresh,
  IconSearch,
  IconStar,
  IconStarFilled,
  IconStarOff,
  IconTrash,
  IconUserCircle,
} from "@tabler/icons-react";
import { useInfiniteQuery, useMutation, useQuery } from "@tanstack/react-query";
import { Link, useNavigate, useParams } from "@tanstack/react-router";
import { AnimatePresence } from "motion/react";
import * as m from "motion/react-m";
import type * as React from "react";
import {
  memo,
  startTransition,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  BotChatMenuItems,
  BotRowComputerChip,
} from "@/components/agents/bot-chat-actions";
import { LazyBotThreadHistoryDialog } from "@/components/agents/bot-thread-history-lazy";
import { ChannelAvatar } from "@/components/channels/avatar";
import {
  AccountDock,
  AccountMenu,
  computeMiniTipPos,
  MiniTipPortal,
  type MiniTipState,
} from "@/components/layout/account-menu";
import { RailSidebar, RailSidebarEdge } from "@/components/layout/rail-sidebar";
import { rosterIdForScope } from "@/components/layout/roster-scope";
import { SidebarRuntimeModeBar } from "@/components/layout/runtime-mode-indicator";
import { SidebarSearchField } from "@/components/layout/sidebar-search-field";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { lazyDialog } from "@/components/ui/lazy-dialog";
import { GlassLens } from "@/components/ui/liquid-glass";
import { PresenceItem, PresenceList } from "@/components/ui/presence";
import {
  type Sidebar,
  SidebarContent,
  SidebarGroup,
  SidebarMenu,
  useCloseMobileDrawer,
  useOptionalSidebar,
} from "@/components/ui/sidebar";
import { Skeleton } from "@/components/ui/skeleton";
import { openTriggerByLabel, snapAnchor } from "@/components/ui/snap-anchor";
import {
  useExternalConnection,
  useResizeObserver,
  useWindowEvent,
} from "@/hooks";
import { useBotChat, useCurrentBotChat } from "@/lib/agents/bot-chat-context";
import { openCreateBot } from "@/lib/agents/create-bot";
import { setAgentPinnedMutationOptions } from "@/lib/agents/mutations";
import { agentListQueryOptions } from "@/lib/agents/queries";
import { sortSidebarRoster } from "@/lib/agents/roster-order";
import { setBotPausedMutationOptions } from "@/lib/bot-lifecycle/mutations";
import {
  type BotAttention,
  botAttentionQueryOptions,
} from "@/lib/bot-lifecycle/queries";
import {
  type BotConversationTarget,
  botConversationTargetsFor,
  hasUnseenActivity,
  latestChannelFor,
} from "@/lib/channels/latest";
import {
  filterOptimisticDeletedChannels,
  setSidebarChannelOrderSnapshot,
  useOptimisticDeletedChannelIds,
} from "@/lib/channels/optimistic-delete";
import { prefetchBotChat, usePrefetchBotChats } from "@/lib/channels/prefetch";
import {
  type ChannelSummary,
  channelListQueryOptions,
} from "@/lib/channels/queries";
import {
  type ChannelSearchFilters,
  type ChannelSearchHit,
  highlightParts,
  useChannelMessageSearch,
} from "@/lib/channels/search";
import { useChannelEvents } from "@/lib/channels/use-channel-events";
import {
  isPlainClick,
  markPendingBot,
  usePendingBot,
} from "@/lib/chat/pending-switch";
import {
  EASE_OUT,
  ENTRANCE_SECONDS,
  usePresenceMount,
  useSharedReducedMotion,
} from "@/lib/motion";
import { usePanelBot } from "@/lib/panels/active-bot";
import { showPanels } from "@/lib/panels/rail-open";
import { relativeTime, useRelativeNow } from "@/lib/relative-time";
import {
  type MessageListEmphasis,
  useMainBot,
  useMessageListEmphasis,
} from "@/lib/settings/message-list";
import {
  requestSidebarSearchFocus,
  useSidebarSearch,
} from "@/lib/sidebar-search";
import {
  cleanSearchSnippet,
  SEARCH_RESULTS_ID,
  searchHitWhen,
} from "@/lib/sidebar-search-nav";
import { cn } from "@/lib/utils";
import { queryClient } from "@/query-client";
import {
  attentionSummary,
  needsInput,
  useAttentionNotifications,
} from "../bot-profile/attention";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "../ui/empty";

// 每个机器人行都带这两个弹窗：用到才加载、打开过才挂载（DESIGN.md §41.3）。「电脑操作」以前把整个设备页拖进了左栏的包。
const DeleteBotDialog = lazyDialog(() =>
  import("@/components/agents/delete-bot-dialog").then(
    (m) => m.DeleteBotDialog,
  ),
);
const BotComputerAccessDialog = lazyDialog(() =>
  import("@/components/devices/bot-computer-access").then(
    (m) => m.BotComputerAccessDialog,
  ),
);
const MainBotPickerDialog = lazyDialog(() =>
  import("@/components/agents/main-bot-picker").then(
    (m) => m.MainBotPickerDialog,
  ),
);
function preloadBotDialogs() {
  DeleteBotDialog.preload();
  LazyBotThreadHistoryDialog.preload();
  BotComputerAccessDialog.preload();
  MainBotPickerDialog.preload();
}

import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { Channel } from "./channel";
import { ChannelPagination } from "./channel-pagination";

/*
 * 左栏只放机器人（用户 2026-10-10 的要求；DESIGN.md §57 导航收敛）：以前底部的「机器人 / 代理 / 团队 Bot / 记忆」
 * 四个上游入口和列表头的「管理」都去掉了。记忆在 设置 → 记忆，机器人资料在每行的「⋯」里。
 */

/**
 * 左栏本地过滤：会话名、摘要、最后一条及参与机器人名（立刻出结果）。
 * 消息正文与分页外会话由 `useChannelMessageSearch` 打服务器（FIX-03 / CB-157），两边合并展示。
 *
 * An empty query returns the input array unchanged rather than a copy, so typing and clearing does
 * not hand `AnimatePresence` a new array identity and restage the whole list.
 */
export function matchingChannels(
  channels: ChannelSummary[] | undefined,
  query: string,
  botNameById?: ReadonlyMap<string, string>,
): ChannelSummary[] {
  if (!channels) {
    return [];
  }
  const needle = query.trim().toLowerCase();
  if (!needle) {
    return channels;
  }
  return channels.filter((channel) => {
    if (
      [channel.name, channel.summary, channel.lastMessage].some((field) =>
        field?.toLowerCase().includes(needle),
      )
    ) {
      return true;
    }
    if (!botNameById || botNameById.size === 0) {
      return false;
    }
    return channel.agentIds.some((id) =>
      botNameById.get(id)?.toLowerCase().includes(needle),
    );
  });
}

/** 左栏搜索同步匹配机器人名与头衔（含尚无会话的机器人，CB-157）。 */
export function matchingBots<T extends { name: string; title?: string | null }>(
  bots: readonly T[] | undefined,
  query: string,
): T[] {
  if (!bots) {
    return [];
  }
  const needle = query.trim().toLowerCase();
  if (!needle) {
    return [];
  }
  return bots.filter((bot) =>
    [bot.name, bot.title].some((field) =>
      field?.toLowerCase().includes(needle),
    ),
  );
}

/** 优先使用服务端返回的参与机器人列表（覆盖群聊与分页外命中），旧服务端回落本地分页与 hit.agentId。 */
export function resolveSearchHitAgentIds(
  hit: Pick<ChannelSearchHit, "agentId" | "agentIds">,
  localChannel?: Pick<ChannelSummary, "agentIds"> | undefined,
): string[] {
  if (hit.agentIds && hit.agentIds.length > 0) return hit.agentIds;
  if (localChannel && localChannel.agentIds.length > 0) {
    return localChannel.agentIds;
  }
  if (hit.agentId) return [hit.agentId];
  return [];
}

/** 搜索命中行右侧来源名：优先发言机器人名，群聊无单一发言机器人时标「群聊」。 */
export function resolveSearchHitBotName(
  hit: Pick<ChannelSearchHit, "agentId">,
  agentIds: readonly string[],
  botNameById: ReadonlyMap<string, string>,
): string | undefined {
  if (hit.agentId) {
    const speaker = botNameById.get(hit.agentId);
    if (speaker) return speaker;
  }
  if (agentIds.length > 1) return "群聊";
  const first = agentIds[0];
  return first ? botNameById.get(first) : undefined;
}

/**
 * Pinned channels first, everything else after, newest activity first within each group.
 *
 * The mirror of a server rule, not the rule itself: the roster query orders pinned-first and its
 * cursor carries the pin, so a pinned channel arrives on page one however long ago it was last
 * spoken in. Sorting here as well is for what happens between refetches — the socket patches a pin
 * onto a loaded row without moving it, and re-sorts a page by recency alone — which is the same
 * reason `byRecency` in use-channel-events.ts mirrors the recency rule. A stable partition, so the
 * recency order inside each group is whatever arrived.
 */
export function pinnedFirst(channels: ChannelSummary[]): ChannelSummary[] {
  return [...channels].sort((a, b) => Number(b.pinned) - Number(a.pinned));
}

/** Unseen activity somewhere you are not looking. The open channel never shows the dot. */
export function isUnread(
  channel: ChannelSummary,
  openChannelId: string | undefined,
): boolean {
  return channel.id !== openChannelId && hasUnseenActivity(channel);
}

/**
 * A roster row that can animate.
 *
 * Two movements only: a channel that did not exist fades in, and a channel that was just spoken in
 * moves to the top. Nothing else animates, a roster that reacts to being read is a roster that
 * moves under the cursor.
 */
function ChannelRow({
  channel,
  animateOrder,
  emphasis,
}: {
  channel: ChannelSummary;
  animateOrder: boolean;
  emphasis: MessageListEmphasis;
}) {
  const shouldReduceMotion = useSharedReducedMotion();
  const now = useRelativeNow();
  // Whether this row is unread, as a boolean, for the same reason `Channel` computes `isOpen`
  // that way: navigating re-renders the rows whose answer changed, not the whole roster.
  const unread = useParams({
    strict: false,
    select: (params) =>
      isUnread(channel, (params as { channelId?: string }).channelId),
  });
  return (
    <m.div
      animate={{ opacity: 1, y: 0 }}
      initial={{
        opacity: 0,
        y: shouldReduceMotion ? 0 : -8,
      }}
      exit={{ opacity: 0 }}
      layout={animateOrder && !shouldReduceMotion ? "position" : false}
      transition={{ duration: ENTRANCE_SECONDS, ease: EASE_OUT }}
    >
      <Channel
        emphasis={emphasis}
        channelId={channel.id}
        threadId={channel.threadId}
        participantIds={channel.agentIds}
        name={channel.name}
        summary={channel.summary ?? undefined}
        lastMessage={channel.lastMessage ?? undefined}
        lastMessageAt={
          channel.lastMessageAt
            ? relativeTime(channel.lastMessageAt, now)
            : undefined
        }
        pinned={channel.pinned}
        unread={unread}
        busy={channel.busy ?? false}
      />
    </m.div>
  );
}

/** FIX-03 / DOG-04：正文命中行 — 第二行带高亮摘要；有 messageId 时深链 ?message= 滚到该条。 */
function SearchHitRow({
  hit,
  agentIds = [],
  botName,
  onExpandChannel,
}: {
  hit: ChannelSearchHit;
  agentIds?: string[];
  /** CB-106：结果里带上机器人名和最近活动时间，不只是会话标题。 */
  botName?: string | undefined;
  /** 同一会话有多条命中时点击徽章展开该会话全部命中。 */
  onExpandChannel?: (channelId: string) => void;
}) {
  const now = useRelativeNow();
  // CB-106 r2：摘要里的 markdown 图片显示成「[图片]」；时间写成「最近活动 8分钟前」。
  const clean = cleanSearchSnippet(hit.snippet, hit.highlight);
  const parts = highlightParts(clean.snippet, clean.highlight);
  const when = searchHitWhen(
    hit.updatedAt ? relativeTime(hit.updatedAt, now) : undefined,
  );
  const meta = [botName, when].filter(Boolean).join(" · ");
  const title = hit.summary?.trim() || hit.name;
  const message = hit.messageId?.trim() || undefined;
  const matchCount = hit.channelMatchCount ?? 0;
  const closeDrawer = useCloseMobileDrawer();
  return (
    <div className="group/hit relative flex items-center gap-1 rounded-lg transition-colors duration-100 hover:bg-foreground/5">
      <Link
        className="flex min-w-0 flex-1 flex-row items-center gap-2 py-2 pl-2 pr-2"
        onClick={closeDrawer}
        params={{ channelId: hit.channelId }}
        search={message ? { message } : {}}
        to="/channel/$channelId"
      >
        <span className="shrink-0">
          <ChannelAvatar participantIds={agentIds} size={32} />
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex min-w-0 items-center gap-1.5">
            <span className="min-w-0 flex-1 truncate text-[0.9rem] leading-5 font-medium tracking-[-1%]">
              {title}
            </span>
          </span>
          {meta ? (
            <span
              className="block truncate text-[11px] leading-4 text-muted-foreground"
              data-testid="search-hit-meta"
            >
              {meta}
            </span>
          ) : null}
          <span className="mt-px block truncate text-[12px] leading-4 text-muted-foreground">
            {parts.before}
            {parts.match ? (
              <mark className="rounded-sm bg-primary/20 px-0.5 text-foreground">
                {parts.match}
              </mark>
            ) : null}
            {parts.after}
          </span>
        </span>
      </Link>
      {matchCount > 1 && onExpandChannel ? (
        <button
          aria-label={`展开 ${matchCount} 条匹配`}
          className="mr-2 shrink-0 self-start mt-2 rounded-full bg-primary/15 px-1.5 py-0.5 text-[10px] font-medium leading-none text-primary tabular-nums transition-colors hover:bg-primary/25"
          data-testid="search-hit-multi-badge"
          onClick={() => onExpandChannel(hit.channelId)}
          type="button"
        >
          {`${matchCount} 条匹配`}
        </button>
      ) : null}
    </div>
  );
}

/** Kept exported from here for existing callers; they live in lib/channels/latest.ts. */
export { hasUnseenActivity, latestChannelFor };

type RosterBot = {
  id: string;
  name: string;
  title?: string | null;
  pinned?: boolean;
  pinnedAt?: string | null;
  canManage?: boolean;
  /** 部署包机器人不能改但管理员能删；旧服务器没有这个字段时按 canManage。 */
  canDelete?: boolean;
};

/** CB-157：搜索态的机器人命中行（含尚无会话的机器人），点选或回车直达其会话或新对话。 */
function SearchBotRow({
  bot,
  selected,
  main,
  conversation,
  attention,
}: {
  bot: RosterBot;
  selected: boolean;
  main: boolean;
  conversation: BotConversationTarget | undefined;
  attention: BotAttention | undefined;
}) {
  const closeDrawer = useCloseMobileDrawer();
  const waiting = attention ? needsInput(attention) : 0;
  const unread = !selected && attention ? attention.unread > 0 : false;
  const paused = attention?.paused ?? false;
  const status = paused
    ? "已暂停"
    : main
      ? "主机器人"
      : conversation
        ? undefined
        : "开始对话";
  const subtitle =
    bot.title?.trim() || (conversation ? "打开最近对话" : "尚未开始对话");
  const body = (
    <>
      <span className="glass-bot-ava shrink-0">
        <ChannelAvatar
          participantIds={[bot.id]}
          selected={selected}
          size={32}
          working={conversation?.channel?.busy ?? false}
        />
        {main ? (
          <span aria-hidden className="glass-bot-star">
            <IconStarFilled className="size-2.5" />
          </span>
        ) : null}
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex min-w-0 items-baseline gap-2">
          <span
            className="min-w-0 flex-1 truncate text-[0.9rem] leading-5 font-medium tracking-[-1%]"
            data-private=""
          >
            {bot.name}
          </span>
          {status ? (
            <span className="shrink-0 text-[11px] leading-4 text-muted-foreground">
              {status}
            </span>
          ) : null}
        </span>
        <span
          className="mt-px block truncate text-[12px] leading-4 text-muted-foreground"
          data-private=""
        >
          {subtitle}
        </span>
      </span>
      {waiting > 0 ? (
        <span
          className="glass-bot-badge"
          title={attention ? attentionSummary(attention) : undefined}
        >
          {waiting}
        </span>
      ) : unread ? (
        <span
          className="glass-bot-dot"
          title={attention ? attentionSummary(attention) : undefined}
        />
      ) : null}
    </>
  );
  const linkClass =
    "flex flex-row py-2 px-2 gap-2 items-center w-full rounded-lg transition-colors duration-100 hover:bg-foreground/5";
  if (conversation) {
    return (
      <Link
        aria-current={selected ? "page" : undefined}
        className={linkClass}
        data-testid="search-bot-row"
        onClick={closeDrawer}
        onFocus={() => prefetchBotChat(bot.id, conversation.channel)}
        onPointerEnter={() => prefetchBotChat(bot.id, conversation.channel)}
        onTouchStart={() => prefetchBotChat(bot.id, conversation.channel)}
        params={{ channelId: conversation.channelId }}
        title={bot.name}
        to="/channel/$channelId"
      >
        {body}
      </Link>
    );
  }
  return (
    <Link
      aria-current={selected ? "page" : undefined}
      className={linkClass}
      data-testid="search-bot-row"
      onClick={closeDrawer}
      search={{ agent: bot.id }}
      title={bot.name}
      to="/channel/new"
    >
      {body}
    </Link>
  );
}

/** 这个人能不能删除这个机器人（服务器 canDeleteAgent 的镜像）。 */
function canDeleteBot(bot: RosterBot) {
  return bot.canDelete ?? bot.canManage ?? false;
}

const BotRow = memo(function BotRow({
  bot,
  selected,
  main,
  conversation,
  attention,
  onToggleMain,
  canReplaceMain = false,
  onSelect,
  onMenuOpenChange,
}: {
  bot: RosterBot;
  selected: boolean;
  main: boolean;
  conversation: BotConversationTarget | undefined;
  attention: BotAttention | undefined;
  onToggleMain: (botId: string, isMain: boolean) => void;
  /** 左栏里还有别的机器人可以接任主机器人。 */
  canReplaceMain?: boolean;
  onSelect?: () => void;
  onMenuOpenChange?: (open: boolean) => void;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const menuMount = usePresenceMount(menuOpen);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [computerOpen, setComputerOpen] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const anyOverlayOpen = menuOpen || deleteOpen || pickerOpen || computerOpen;
  const onMenuOpenChangeRef = useRef(onMenuOpenChange);
  onMenuOpenChangeRef.current = onMenuOpenChange;
  useExternalConnection(anyOverlayOpen, () => {
    onMenuOpenChangeRef.current?.(true);
    return () => {
      onMenuOpenChangeRef.current?.(false);
    };
  });
  const handleMenuOpenChange = useCallback((nextOpen: boolean) => {
    if (nextOpen) preloadBotDialogs();
    setMenuOpen(nextOpen);
  }, []);
  const resume = useMutation(setBotPausedMutationOptions(queryClient));
  const togglePinned = useMutation(setAgentPinnedMutationOptions(queryClient));
  const waiting = attention ? needsInput(attention) : 0;
  const unread = !selected && attention ? attention.unread > 0 : false;
  const paused = attention?.paused ?? false;
  const busy = conversation?.channel?.busy ?? false;
  // DESIGN v4.1：当前对话的机器人控件（设置窗格 / 计算机 / 新话题）由聊天页登记，在这一行里操作。
  const chat = useBotChat(bot.id);
  // 正在切到别的机器人时，旧对话登记的控件不再让这一行亮着（FIX-PLAN F0）。
  const pendingBot = usePendingBot();
  const lit =
    selected ||
    (Boolean(chat) && (pendingBot === null || pendingBot === bot.id));
  // 手机抽屉里点机器人：进它的对话并收起抽屉（以前抽屉留着盖在对话上，要再点一下遮罩）。
  const sidebar = useOptionalSidebar();
  const closeDrawer = useCloseMobileDrawer();
  // 切会话即时反馈（FIX-PLAN F0）：高亮先到，对话随后。
  // 手机抽屉照旧走链接（抽屉收起要跟路由 push 同一拍，见 useCloseMobileDrawer），不延后导航。
  const navigate = useNavigate();
  const openChat = (event: React.MouseEvent) => {
    if (sidebar?.isMobile) {
      closeDrawer();
      return;
    }
    if (!isPlainClick(event)) return;
    onSelect?.();
    if (!conversation || selected) return;
    event.preventDefault();
    markPendingBot(bot.id);
    const channelId = conversation.channelId;
    startTransition(() => {
      void navigate({ to: "/channel/$channelId", params: { channelId } });
    });
  };
  const content = (
    <>
      <span className="glass-bot-ava">
        <ChannelAvatar
          participantIds={[bot.id]}
          selected={selected}
          size={28}
          working={busy}
        />
      </span>
      <span className="glass-bot-text">
        <span className="glass-item-t" data-private="">
          <span className="truncate">{bot.name}</span>
          {main ? (
            <span
              aria-hidden
              className="glass-bot-star glass-bot-star-inline"
              title={"主机器人"}
            >
              <IconStarFilled className="size-3" />
            </span>
          ) : null}
        </span>
        {paused ? (
          <span className="glass-item-s">{"已暂停"}</span>
        ) : bot.title ? (
          <span
            className={cn("glass-item-s", busy && "is-busy")}
            data-private=""
          >
            {bot.title}
          </span>
        ) : null}
      </span>
      {!main && bot.pinned ? (
        <span
          aria-label={"已固定"}
          className="shrink-0 text-muted-foreground/75"
          role="img"
          title={"已固定"}
        >
          <IconPin className="size-3.5" />
        </span>
      ) : null}
      {waiting > 0 ? (
        <span
          className="glass-bot-badge bot-wait-pill"
          title={attention ? attentionSummary(attention) : undefined}
        >
          {waiting}
        </span>
      ) : busy ? (
        <span aria-hidden className="working-bars">
          <span />
          <span />
          <span />
        </span>
      ) : unread ? (
        <span
          className="glass-bot-dot"
          title={attention ? attentionSummary(attention) : undefined}
        />
      ) : null}
    </>
  );
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: 容器只代理指针 / 右键 / 双击事件，键盘入口在内部的链接和按钮上
    <div
      className={cn("glass-bot-row", lit && "is-on", menuOpen && "menu-open")}
      onContextMenu={(event) => {
        event.preventDefault();
        handleMenuOpenChange(true);
      }}
    >
      {conversation ? (
        <Link
          aria-current={selected ? "page" : undefined}
          className="glass-bot-link"
          onClick={openChat}
          onFocus={() => prefetchBotChat(bot.id, conversation.channel)}
          onPointerEnter={() => prefetchBotChat(bot.id, conversation.channel)}
          onTouchStart={() => prefetchBotChat(bot.id, conversation.channel)}
          params={{ channelId: conversation.channelId }}
          title={bot.name}
          to="/channel/$channelId"
        >
          {content}
        </Link>
      ) : (
        <Link
          aria-current={selected ? "page" : undefined}
          className="glass-bot-link"
          onClick={openChat}
          search={{ agent: bot.id }}
          title={bot.name}
          to="/channel/new"
        >
          {content}
        </Link>
      )}
      <BotRowComputerChip chat={chat} />
      <DropdownMenu
        onOpenChange={handleMenuOpenChange}
        onOpenChangeComplete={(next) => {
          if (!next) menuMount.onExited();
        }}
        open={menuOpen}
      >
        <DropdownMenuTrigger
          render={
            <button
              aria-label={`${bot.name} 机器人菜单`}
              className="glass-bot-more"
              title={"机器人菜单"}
              type="button"
            />
          }
        >
          <IconDots className="size-4" />
        </DropdownMenuTrigger>
        {menuMount.mounted ? (
          <BotMenuContent
            bot={bot}
            chat={chat}
            conversationChannelId={conversation?.channelId}
            main={main}
            onComputer={() => setComputerOpen(true)}
            onDelete={() => setDeleteOpen(true)}
            onResume={() => resume.mutate({ agentId: bot.id, paused: false })}
            onSelect={onSelect}
            onToggleMain={() => onToggleMain(bot.id, main)}
            onTogglePinned={() =>
              togglePinned.mutate({ agentId: bot.id, pinned: !bot.pinned })
            }
            onReplaceMain={
              main && canReplaceMain ? () => setPickerOpen(true) : null
            }
            paused={paused}
          />
        ) : null}
      </DropdownMenu>
      {canDeleteBot(bot) ? (
        <DeleteBotDialog
          bot={{ id: bot.id, name: bot.name }}
          onOpenChange={setDeleteOpen}
          open={deleteOpen}
          selectedBotId={selected ? bot.id : undefined}
        />
      ) : null}
      {main && canReplaceMain ? (
        <MainBotPickerDialog
          currentName={bot.name}
          onOpenChange={setPickerOpen}
          open={pickerOpen}
        />
      ) : null}
      <BotComputerAccessDialog
        agentId={bot.id}
        botName={bot.name}
        onOpenChange={setComputerOpen}
        open={computerOpen}
      />
    </div>
  );
});

/**
 * 机器人「⋯」菜单（DESIGN v4.1 §W5，在左栏机器人行；DESIGN.md §57 导航收敛后的顺序）：
 * 机器人资料 · 历史对话 · 新话题 · 面板 · 电脑操作… ‖ 设为主机器人（主机器人：取消 / 更换主机器人…）· 恢复运行 ‖ 删除机器人…（主机器人没有）
 */
function BotMenuContent({
  bot,
  chat,
  conversationChannelId,
  main,
  paused,
  onToggleMain,
  onTogglePinned,
  onReplaceMain,
  onResume,
  onDelete,
  onComputer,
  onSelect,
}: {
  bot: RosterBot;
  chat: ReturnType<typeof useBotChat>;
  conversationChannelId: string | undefined;
  main: boolean | null;
  paused: boolean;
  onToggleMain: (() => void) | null;
  onTogglePinned?: (() => void) | null;
  /** 「更换主机器人…」：只在主机器人自己的菜单里、且有别的机器人可选时给。 */
  onReplaceMain?: (() => void) | null;
  onResume: () => void;
  onDelete: () => void;
  /** 「电脑操作…」：账号下关联的设备（所有机器人共用）。null = 不显示（例如隐藏的浏览器机器人）。 */
  onComputer: (() => void) | null;
  onSelect?: () => void;
}) {
  const icon = "size-[18px] shrink-0 opacity-80";
  const navigate = useNavigate();
  const { botId: panelBotId } = usePanelBot();
  // 菜单离左栏卡片右边 8px、顶边与机器人行齐平（DESIGN.md §34.3），而不是挨着 ⋯ 小按钮压在卡片上。
  const anchor = useMemo(
    () =>
      snapAnchor(openTriggerByLabel(`${bot.name} 机器人菜单`), {
        x: ".glass-side-card",
        y: ".glass-bot-row",
      }),
    [bot.name],
  );
  const closeDrawer = useCloseMobileDrawer();
  const finishNavigation = useCallback(() => {
    closeDrawer();
    onSelect?.();
  }, [closeDrawer, onSelect]);
  // 面板跟着「当前机器人」走：不是当前的就先进入它应打开的会话（未读优先），再打开面板。
  const openPanels = async () => {
    if (panelBotId !== bot.id) {
      if (conversationChannelId)
        await navigate({
          to: "/channel/$channelId",
          params: { channelId: conversationChannelId },
        });
      else await navigate({ to: "/channel/new", search: { agent: bot.id } });
    }
    showPanels();
    finishNavigation();
  };
  // 窄窗口（左栏是抽屉、几乎占满窗口）右边放不下：改成贴着机器人行下方弹出、右边与卡片齐平，菜单留在窗口里（DESIGN.md §36.3）。
  const drawer = Boolean(useOptionalSidebar()?.isMobile);
  // M3-11：资料 · 历史对话 · 新话题 · 面板会换页或在聊天页上开窗格，做完收起手机抽屉或浮岛快速切换，否则遮在上面。
  // 电脑操作… / 设为主 / 更换主 / 恢复运行 / 删除 的对话框挂在机器人行里，收起会把它们一起卸掉，所以不关。
  return (
    <DropdownMenuContent
      align={drawer ? "end" : "start"}
      anchor={anchor}
      className="glass-pop bot-menu-pop"
      side={drawer ? "bottom" : "right"}
      sideOffset={drawer ? 4 : 8}
    >
      <DropdownMenuItem
        className="glass-mi"
        render={
          <Link
            onClick={finishNavigation}
            params={{ agentId: bot.id }}
            to="/bots/$agentId"
          />
        }
      >
        <IconUserCircle className={icon} />
        <span className="min-w-0 flex-1">{"机器人资料"}</span>
      </DropdownMenuItem>
      <BotChatMenuItems
        agentId={bot.id}
        chat={chat}
        onDone={finishNavigation}
      />
      <DropdownMenuItem className="glass-mi" onClick={() => void openPanels()}>
        <IconLayoutDashboard className={icon} />
        <span className="min-w-0 flex-1">
          <span className="block">{"面板"}</span>
          <span className="glass-mi-sub">{"它做的仪表盘、列表和小工具"}</span>
        </span>
      </DropdownMenuItem>
      {onComputer ? (
        <DropdownMenuItem className="glass-mi" onClick={onComputer}>
          <IconDeviceDesktop className={icon} />
          <span className="min-w-0 flex-1">
            <span className="block">{"电脑操作…"}</span>
            <span className="glass-mi-sub">
              {"你关联的设备，所有机器人共用"}
            </span>
          </span>
        </DropdownMenuItem>
      ) : null}
      {onToggleMain || onTogglePinned || paused ? (
        <DropdownMenuSeparator className="glass-sep" />
      ) : null}
      {onToggleMain ? (
        <DropdownMenuItem className="glass-mi" onClick={onToggleMain}>
          {main ? (
            <IconStarOff className={icon} />
          ) : (
            <IconStar className={icon} />
          )}
          <span className="min-w-0 flex-1">
            {main ? "取消主机器人" : "设为主机器人"}
          </span>
        </DropdownMenuItem>
      ) : null}
      {main && onReplaceMain ? (
        <DropdownMenuItem className="glass-mi" onClick={onReplaceMain}>
          <IconArrowsExchange className={icon} />
          <span className="min-w-0 flex-1">{"更换主机器人…"}</span>
        </DropdownMenuItem>
      ) : null}
      {onTogglePinned ? (
        <DropdownMenuItem className="glass-mi" onClick={onTogglePinned}>
          {bot.pinned ? (
            <IconPinnedOff className={icon} />
          ) : (
            <IconPin className={icon} />
          )}
          <span className="min-w-0 flex-1">
            {bot.pinned ? "取消固定" : "固定在顶部"}
          </span>
        </DropdownMenuItem>
      ) : null}
      {paused ? (
        <DropdownMenuItem className="glass-mi" onClick={onResume}>
          <IconPlayerPause className={icon} />
          <span className="min-w-0 flex-1">{"恢复运行"}</span>
        </DropdownMenuItem>
      ) : null}
      {/* 主机器人不能从菜单直接删（CB-091）：先取消或更换主机器人。 */}
      {canDeleteBot(bot) && !main ? (
        <>
          <DropdownMenuSeparator className="glass-sep" />
          <DropdownMenuItem
            className="glass-mi is-danger"
            onClick={onDelete}
            variant="destructive"
          >
            <IconTrash className={icon} />
            <span className="min-w-0 flex-1">{"删除机器人…"}</span>
          </DropdownMenuItem>
        </>
      ) : null}
    </DropdownMenuContent>
  );
}

/**
 * 当前对话的机器人不在列表里（隐藏的机器人，例如浏览器机器人）时，在列表顶部临时给它一行，
 * 这样它的「⋯」和计算机提示仍然够得着。
 */
function HiddenChatBotRow({
  known,
  onSelect,
  onMenuOpenChange,
}: {
  known: Set<string>;
  onSelect?: () => void;
  onMenuOpenChange?: (open: boolean) => void;
}) {
  const current = useCurrentBotChat();
  const agents = useQuery(agentListQueryOptions());
  if (!current || known.has(current.agentId)) return null;
  const profile = agents.data?.find((a) => a.id === current.agentId);
  const bot: RosterBot = {
    id: current.agentId,
    name: profile?.name ?? current.fallbackName ?? "",
    title: profile?.title ?? null,
  };
  return (
    <>
      <div className="glass-sec">
        <span>{"当前对话"}</span>
      </div>
      <div className="glass-bot-list mb-2">
        <HiddenBotRow
          bot={bot}
          chat={current}
          onMenuOpenChange={onMenuOpenChange}
          onSelect={onSelect}
        />
      </div>
    </>
  );
}

function HiddenBotRow({
  bot,
  chat,
  onSelect,
  onMenuOpenChange,
}: {
  bot: RosterBot;
  chat: NonNullable<ReturnType<typeof useBotChat>>;
  onSelect?: () => void;
  onMenuOpenChange?: (open: boolean) => void;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const menuMount = usePresenceMount(menuOpen);
  const onMenuOpenChangeRef = useRef(onMenuOpenChange);
  onMenuOpenChangeRef.current = onMenuOpenChange;
  useExternalConnection(menuOpen, () => {
    onMenuOpenChangeRef.current?.(true);
    return () => {
      onMenuOpenChangeRef.current?.(false);
    };
  });
  return (
    <div className={cn("glass-bot-row is-on", menuOpen && "menu-open")}>
      <span className="glass-bot-link">
        <span className="glass-bot-ava">
          <ChannelAvatar participantIds={[bot.id]} selected size={28} />
        </span>
        <span className="glass-bot-text">
          <span className="glass-item-t" data-private="">
            {bot.name}
          </span>
          {bot.title ? (
            <span className="glass-item-s" data-private="">
              {bot.title}
            </span>
          ) : null}
        </span>
      </span>
      <BotRowComputerChip chat={chat} />
      <DropdownMenu
        onOpenChange={setMenuOpen}
        onOpenChangeComplete={(next) => {
          if (!next) menuMount.onExited();
        }}
        open={menuOpen}
      >
        <DropdownMenuTrigger
          render={
            <button
              aria-label={`${bot.name} 机器人菜单`}
              className="glass-bot-more"
              title={"机器人菜单"}
              type="button"
            />
          }
        >
          <IconDots className="size-4" />
        </DropdownMenuTrigger>
        {menuMount.mounted ? (
          <BotMenuContent
            bot={bot}
            chat={chat}
            conversationChannelId={undefined}
            main={null}
            onComputer={null}
            onDelete={() => {}}
            onResume={() => {}}
            onSelect={onSelect}
            onToggleMain={null}
            paused={false}
          />
        ) : null}
      </DropdownMenu>
    </div>
  );
}

export function AppSidebar({ ...props }: React.ComponentProps<typeof Sidebar>) {
  const emphasis = useMessageListEmphasis();
  const channels = useInfiniteQuery(channelListQueryOptions());
  const hiddenChannelIds = useOptimisticDeletedChannelIds();
  const visibleChannelsData = useMemo(
    () => filterOptimisticDeletedChannels(channels.data, hiddenChannelIds),
    [channels.data, hiddenChannelIds],
  );
  // One socket for the app, opened where the roster is kept live.
  useChannelEvents();
  const search = useSidebarSearch();
  const sidebar = useOptionalSidebar();
  const scrollRoot = useRef<HTMLDivElement>(null);
  const cardRef = useRef<HTMLElement>(null);
  const agents = useQuery(agentListQueryOptions());
  const roster = useMemo(
    () => (agents.data ?? []).filter((bot) => !bot.hidden),
    [agents.data],
  );
  const attention = useQuery(botAttentionQueryOptions());
  useAttentionNotifications(attention.data);
  const attentionById = useMemo(
    () => new Map((attention.data ?? []).map((a) => [a.agentId, a])),
    [attention.data],
  );
  const { botId: routeBotId } = usePanelBot();
  // 正在切过去的机器人先亮（FIX-PLAN F0），路由跟上后清掉，回到按路由算。
  const pendingBotId = usePendingBot();
  const selectedBotId = pendingBotId ?? routeBotId;
  const { mainBotId, setMainBot } = useMainBot();
  const { mainBot, others, ordered } = useMemo(
    () => sortSidebarRoster(roster, mainBotId),
    [roster, mainBotId],
  );
  const orderedIds = useMemo(() => ordered.map((bot) => bot.id), [ordered]);
  const knownIds = useMemo(
    () => new Set(roster.map((bot) => bot.id)),
    [roster],
  );
  useLayoutEffect(() => {
    setSidebarChannelOrderSnapshot({
      orderedBotIds: orderedIds,
      orderedChannels: visibleChannelsData,
      attentionByBotId: attentionById,
      knownBotIds: knownIds,
    });
  }, [orderedIds, visibleChannelsData, attentionById, knownIds]);
  // 预建 botId → 应打开会话索引，将侧栏渲染从 O(B×C) 线性全扫降至 O(C+B)。
  // 未读会话优先于最新单聊；服务器给出的 unreadChannelId 覆盖未加载分页与群聊。
  const conversationTargetByBot = useMemo(
    () =>
      botConversationTargetsFor(orderedIds, visibleChannelsData, attentionById),
    [orderedIds, visibleChannelsData, attentionById],
  );
  // 空闲时预取主机器人和左栏前几个的对话，切过去就是现成的（DESIGN.md §83）。
  usePrefetchBotChats(orderedIds, conversationTargetByBot, routeBotId);
  const handleToggleMain = useCallback(
    (botId: string, isMain: boolean) => setMainBot(isMain ? null : botId),
    [setMainBot],
  );

  const botNameById = useMemo(
    () => new Map((agents.data ?? []).map((bot) => [bot.id, bot.name])),
    [agents.data],
  );
  const channelById = useMemo(
    () =>
      new Map(
        (visibleChannelsData ?? []).map((channel) => [channel.id, channel]),
      ),
    [visibleChannelsData],
  );
  const routeParams = useParams({ strict: false }) as { channelId?: string };
  const activeChannelId = routeParams.channelId ?? null;
  const [filterAgentId, setFilterAgentId] = useState<string | null>(null);
  const [filterRole, setFilterRole] = useState<"user" | "assistant" | null>(
    null,
  );
  const [filterDateRange, setFilterDateRange] = useState<
    "7d" | "30d" | "90d" | null
  >(null);
  const [filterChannelId, setFilterChannelId] = useState<string | null>(null);
  const hasActiveFilters = Boolean(
    filterAgentId || filterRole || filterDateRange || filterChannelId,
  );
  const clearSearchFilters = useCallback(() => {
    setFilterAgentId(null);
    setFilterRole(null);
    setFilterDateRange(null);
    setFilterChannelId(null);
  }, []);

  const searchFilters = useMemo<ChannelSearchFilters | undefined>(() => {
    if (!hasActiveFilters) return undefined;
    let from: string | undefined;
    if (filterDateRange) {
      const days =
        filterDateRange === "7d" ? 7 : filterDateRange === "30d" ? 30 : 90;
      const date = new Date(Date.now() - days * 86_400_000);
      date.setUTCHours(0, 0, 0, 0);
      from = date.toISOString();
    }
    return {
      ...(filterChannelId ? { channelId: filterChannelId } : {}),
      ...(filterAgentId ? { agentId: filterAgentId } : {}),
      ...(filterRole ? { role: filterRole } : {}),
      ...(from ? { from } : {}),
    };
  }, [
    hasActiveFilters,
    filterChannelId,
    filterAgentId,
    filterRole,
    filterDateRange,
  ]);

  const trimmedSearch = search.trim();
  const searching = trimmedSearch.length > 0;
  const matchedBots =
    searching && !hasActiveFilters ? matchingBots(ordered, search) : [];
  const titleMatches =
    searching && !hasActiveFilters
      ? pinnedFirst(matchingChannels(visibleChannelsData, search, botNameById))
      : [];
  const contentSearch = useChannelMessageSearch(search, searchFilters);
  const rawContentHits =
    contentSearch.debouncedQuery === trimmedSearch
      ? (contentSearch.data ?? [])
      : [];
  const contentHits =
    hiddenChannelIds.size > 0
      ? rawContentHits.filter((hit) => !hiddenChannelIds.has(hit.channelId))
      : rawContentHits;
  const contentHitByChannelId = new Map(
    contentHits.map((hit) => [hit.channelId, hit]),
  );
  // 标题命中优先；正文命中与分页外元数据命中补上本地第 1 页没扫到的会话。
  const titleIds = new Set(titleMatches.map((c) => c.id));
  const extraHits = hasActiveFilters
    ? contentHits
    : contentHits.filter((hit) => !titleIds.has(hit.channelId));
  const visibleChannels = titleMatches;
  const hasApproximateDateHits =
    Boolean(filterDateRange) &&
    contentHits.some((hit) => hit.approximateTimestamp);
  // CR-P2-03：搜索失败不能当成「没有结果」。
  const searchFailed =
    searching &&
    contentSearch.debouncedQuery === trimmedSearch &&
    contentSearch.isError &&
    !contentSearch.isSearching;
  const searchEmpty =
    searching &&
    !searchFailed &&
    matchedBots.length === 0 &&
    visibleChannels.length === 0 &&
    extraHits.length === 0 &&
    !contentSearch.isSearching;

  const row = (bot: RosterBot, isMain: boolean) => (
    <BotRow
      attention={attentionById.get(bot.id)}
      bot={bot}
      canReplaceMain={isMain && others.length > 0}
      key={bot.id}
      conversation={conversationTargetByBot.get(bot.id)}
      main={isMain}
      onToggleMain={handleToggleMain}
      selected={selectedBotId === bot.id}
    />
  );

  const rosterLoading = agents.isPending && !agents.data;
  const rosterError = agents.isError && !agents.data;
  const retryRoster = useCallback(() => {
    void agents.refetch();
  }, [agents]);

  const collapsed = Boolean(
    sidebar && !sidebar.isMobile && sidebar.state === "collapsed",
  );
  if (collapsed) {
    const railBots = ordered;
    return (
      <RailSidebar collapsible="icon" variant="floating" {...props}>
        <BotMiniRail
          attentionById={attentionById}
          bots={railBots}
          conversationTargetByBot={conversationTargetByBot}
          error={rosterError}
          loading={rosterLoading}
          mainBotId={mainBot?.id ?? null}
          onRetry={retryRoster}
          retrying={agents.isFetching}
          selectedBotId={selectedBotId}
        />
      </RailSidebar>
    );
  }

  return (
    <RailSidebar collapsible="icon" variant="floating" {...props}>
      <SidebarContent
        className="glass-side-full overflow-hidden"
        id={rosterIdForScope("app")}
      >
        <section
          aria-label={searching ? "搜索结果" : "机器人"}
          className="glass-card glass-side-card a-sidebar-card min-h-0 flex-1"
          data-surface="bare"
          ref={cardRef}
        >
          <div className="side-search-wrap side-search-row">
            <SidebarSearchField />
          </div>
          {!searching ? (
            <div className="side-sec-label">
              <span>{"我的 AI 伙伴"}</span>
              <Tooltip>
                <TooltipTrigger
                  render={
                    <button
                      aria-label={"新建机器人"}
                      className="side-sec-add"
                      onClick={openCreateBot}
                      type="button"
                    />
                  }
                >
                  <IconPlus className="size-3.5" />
                </TooltipTrigger>
                <TooltipContent side="bottom" sideOffset={6}>
                  {"新建机器人"}
                </TooltipContent>
              </Tooltip>
            </div>
          ) : null}
          {searching ? (
            <div
              className="ch-view-enter flex min-h-0 flex-1 flex-col"
              key="search"
            >
              {/* 紧凑筛选胶囊条（机器人 / 角色 / 时间范围 / 当前对话 + 一键清除） */}
              <fieldset
                aria-label="搜索筛选条件"
                className="flex min-w-0 items-center justify-between gap-1.5 border-0 px-2 pb-1.5"
                data-testid="sidebar-search-filters"
              >
                <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto scrollbar-thin pb-0.5">
                  <DropdownMenu>
                    <DropdownMenuTrigger
                      render={
                        <button
                          className={cn(
                            "shrink-0 whitespace-nowrap rounded-full border px-2 py-0.5 text-[11px] font-medium transition-colors",
                            filterAgentId
                              ? "border-primary/30 bg-primary/15 text-primary"
                              : "border-border/70 bg-background/70 text-muted-foreground hover:bg-foreground/5",
                          )}
                          data-testid="sidebar-filter-bot"
                          type="button"
                        />
                      }
                    >
                      {filterAgentId
                        ? `机器人: ${botNameById.get(filterAgentId) ?? "已选"}`
                        : "机器人"}
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="start" className="min-w-36">
                      <DropdownMenuItem onClick={() => setFilterAgentId(null)}>
                        {"全部机器人"}
                      </DropdownMenuItem>
                      {ordered.map((bot) => (
                        <DropdownMenuItem
                          key={bot.id}
                          onClick={() => setFilterAgentId(bot.id)}
                        >
                          {bot.name}
                        </DropdownMenuItem>
                      ))}
                    </DropdownMenuContent>
                  </DropdownMenu>

                  <DropdownMenu>
                    <DropdownMenuTrigger
                      render={
                        <button
                          className={cn(
                            "shrink-0 whitespace-nowrap rounded-full border px-2 py-0.5 text-[11px] font-medium transition-colors",
                            filterRole
                              ? "border-primary/30 bg-primary/15 text-primary"
                              : "border-border/70 bg-background/70 text-muted-foreground hover:bg-foreground/5",
                          )}
                          data-testid="sidebar-filter-role"
                          type="button"
                        />
                      }
                    >
                      {filterRole === "user"
                        ? "角色: 用户"
                        : filterRole === "assistant"
                          ? "角色: 助手"
                          : "角色"}
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="start" className="min-w-28">
                      <DropdownMenuItem onClick={() => setFilterRole(null)}>
                        {"全部角色"}
                      </DropdownMenuItem>
                      <DropdownMenuItem onClick={() => setFilterRole("user")}>
                        {"用户"}
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        onClick={() => setFilterRole("assistant")}
                      >
                        {"助手"}
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>

                  <DropdownMenu>
                    <DropdownMenuTrigger
                      render={
                        <button
                          className={cn(
                            "shrink-0 whitespace-nowrap rounded-full border px-2 py-0.5 text-[11px] font-medium transition-colors",
                            filterDateRange
                              ? "border-primary/30 bg-primary/15 text-primary"
                              : "border-border/70 bg-background/70 text-muted-foreground hover:bg-foreground/5",
                          )}
                          data-testid="sidebar-filter-date"
                          type="button"
                        />
                      }
                    >
                      {filterDateRange === "7d"
                        ? "近 7 天"
                        : filterDateRange === "30d"
                          ? "近 30 天"
                          : filterDateRange === "90d"
                            ? "近 90 天"
                            : "时间"}
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="start" className="min-w-28">
                      <DropdownMenuItem
                        onClick={() => setFilterDateRange(null)}
                      >
                        {"全部时间"}
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        onClick={() => setFilterDateRange("7d")}
                      >
                        {"近 7 天"}
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        onClick={() => setFilterDateRange("30d")}
                      >
                        {"近 30 天"}
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        onClick={() => setFilterDateRange("90d")}
                      >
                        {"近 90 天"}
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>

                  {activeChannelId || filterChannelId ? (
                    <button
                      aria-pressed={Boolean(filterChannelId)}
                      className={cn(
                        "shrink-0 whitespace-nowrap rounded-full border px-2 py-0.5 text-[11px] font-medium transition-colors",
                        filterChannelId
                          ? "border-primary/30 bg-primary/15 text-primary"
                          : "border-border/70 bg-background/70 text-muted-foreground hover:bg-foreground/5",
                      )}
                      data-testid="sidebar-filter-channel"
                      onClick={() =>
                        setFilterChannelId((prev) =>
                          prev ? null : activeChannelId,
                        )
                      }
                      type="button"
                    >
                      {filterChannelId && filterChannelId !== activeChannelId
                        ? `会话: ${channelById.get(filterChannelId)?.name ?? "已选"}`
                        : "当前对话"}
                    </button>
                  ) : null}
                </div>

                {hasActiveFilters ? (
                  <button
                    className="shrink-0 text-[11px] text-muted-foreground transition-colors hover:text-primary"
                    data-testid="sidebar-search-clear-filters"
                    onClick={clearSearchFilters}
                    type="button"
                  >
                    {"清除"}
                  </button>
                ) : null}
              </fieldset>

              {hasApproximateDateHits ? (
                <div
                  className="px-2.5 pb-1 text-[10.5px] text-muted-foreground"
                  data-testid="sidebar-search-approx-note"
                >
                  {"1:1 旧消息按会话时间近似筛选"}
                </div>
              ) : null}

              <div className="glass-sec flex items-center justify-between">
                <span>{`搜索“${trimmedSearch}”`}</span>
                {!contentSearch.isSearching &&
                visibleChannels.length + extraHits.length > 0 ? (
                  <span className="text-[11px] tabular-nums text-muted-foreground">
                    {visibleChannels.length + extraHits.length}
                  </span>
                ) : null}
              </div>
              {/* CB-106 r2 / CB-157：读屏的 listbox；每条结果外面包一层 option，和输入框的 combobox 对上。 */}
              <div
                aria-label={"搜索结果"}
                className="glass-side-scroll"
                id={SEARCH_RESULTS_ID}
                ref={scrollRoot}
                role="listbox"
              >
                <SidebarMenu role="presentation">
                  <SidebarGroup className="gap-px p-0" role="presentation">
                    {searchFailed ? (
                      <div className="py-4">
                        <Empty className="border border-dashed min-h-[30dvh]">
                          <EmptyHeader>
                            <EmptyTitle>{"搜索暂时不可用"}</EmptyTitle>
                            <EmptyDescription className="text-pretty">
                              {
                                "消息正文搜索没成功，请稍后再试。机器人、会话名和摘要的匹配结果仍会显示在下面（如果有）。"
                              }
                            </EmptyDescription>
                          </EmptyHeader>
                        </Empty>
                      </div>
                    ) : null}
                    {searchEmpty ? (
                      <div className="py-4">
                        <Empty className="border border-dashed min-h-[30dvh]">
                          <EmptyHeader>
                            <EmptyTitle>{"没有会话匹配您的搜索"}</EmptyTitle>
                            <EmptyDescription className="text-pretty">
                              {`“${trimmedSearch}”不在机器人、会话名、摘要或消息正文里。`}
                            </EmptyDescription>
                          </EmptyHeader>
                        </Empty>
                      </div>
                    ) : null}
                    {matchedBots.length > 0 ? (
                      <>
                        <div className="glass-sec" role="presentation">
                          <span>{"机器人"}</span>
                        </div>
                        {matchedBots.map((bot) => (
                          <div
                            aria-selected={false}
                            key={`bot-${bot.id}`}
                            role="option"
                            tabIndex={-1}
                          >
                            <SearchBotRow
                              attention={attentionById.get(bot.id)}
                              bot={bot}
                              conversation={conversationTargetByBot.get(bot.id)}
                              main={mainBot?.id === bot.id}
                              selected={selectedBotId === bot.id}
                            />
                          </div>
                        ))}
                      </>
                    ) : null}
                    {matchedBots.length > 0 &&
                    (visibleChannels.length > 0 ||
                      extraHits.length > 0 ||
                      contentSearch.isSearching) ? (
                      <div className="glass-sec" role="presentation">
                        <span>{"会话与消息"}</span>
                      </div>
                    ) : null}
                    {contentSearch.isSearching &&
                    visibleChannels.length === 0 &&
                    extraHits.length === 0 ? (
                      <div className="px-2 py-3 text-[12px] text-muted-foreground">
                        {"正在搜索消息…"}
                      </div>
                    ) : null}
                    <AnimatePresence initial={false}>
                      {visibleChannels.map((channel) => {
                        const hit = contentHitByChannelId.get(channel.id);
                        if (hit && hit.matchKind !== "metadata") {
                          const resolvedAgentIds = resolveSearchHitAgentIds(
                            hit,
                            channel,
                          );
                          return (
                            <m.div
                              animate={{ opacity: 1 }}
                              aria-selected={false}
                              exit={{ opacity: 0 }}
                              initial={{ opacity: 0 }}
                              key={`hit-${channel.id}`}
                              role="option"
                              tabIndex={-1}
                            >
                              <SearchHitRow
                                agentIds={resolvedAgentIds}
                                botName={resolveSearchHitBotName(
                                  hit,
                                  resolvedAgentIds,
                                  botNameById,
                                )}
                                hit={{
                                  ...hit,
                                  name: channel.name,
                                  summary: channel.summary ?? hit.summary,
                                }}
                                onExpandChannel={
                                  filterChannelId
                                    ? undefined
                                    : setFilterChannelId
                                }
                              />
                            </m.div>
                          );
                        }
                        return (
                          <div
                            aria-selected={false}
                            key={channel.id}
                            role="option"
                            tabIndex={-1}
                          >
                            <ChannelRow
                              animateOrder={false}
                              channel={channel}
                              emphasis={emphasis}
                            />
                          </div>
                        );
                      })}
                      {extraHits.map((hit, index) => {
                        const resolvedAgentIds = resolveSearchHitAgentIds(
                          hit,
                          channelById.get(hit.channelId),
                        );
                        return (
                          <m.div
                            animate={{ opacity: 1 }}
                            aria-selected={false}
                            exit={{ opacity: 0 }}
                            initial={{ opacity: 0 }}
                            role="option"
                            tabIndex={-1}
                            key={`extra-${hit.channelId}-${hit.messageId ?? `${index}-${hit.snippet.slice(0, 12)}`}`}
                          >
                            <SearchHitRow
                              agentIds={resolvedAgentIds}
                              botName={resolveSearchHitBotName(
                                hit,
                                resolvedAgentIds,
                                botNameById,
                              )}
                              hit={hit}
                              onExpandChannel={
                                filterChannelId ? undefined : setFilterChannelId
                              }
                            />
                          </m.div>
                        );
                      })}
                    </AnimatePresence>
                    <ChannelPagination query={channels} />
                  </SidebarGroup>
                </SidebarMenu>
              </div>
            </div>
          ) : (
            <div
              className="glass-side-scroll glass-bot-scroll ch-view-enter"
              key="roster"
            >
              <HiddenChatBotRow known={knownIds} />
              {/* §139：不再有「主机器人 / 其他」分组标签——主机器人置顶、头像带星，中间一条细分隔线。 */}
              <div className="glass-bot-list relative">
                {rosterLoading ? (
                  <div
                    aria-busy="true"
                    aria-label={"正在加载机器人列表"}
                    className="flex flex-col gap-1.5 px-1 py-1"
                    data-testid="sidebar-roster-skeleton"
                    role="status"
                  >
                    {[0, 1, 2, 3].map((slot) => (
                      <div
                        className="flex h-11 items-center gap-2.5 px-2"
                        key={slot}
                      >
                        <Skeleton className="size-7 shrink-0 rounded-full" />
                        <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                          <Skeleton className="h-3.5 w-24 rounded" />
                          <Skeleton className="h-2.5 w-16 rounded" />
                        </div>
                      </div>
                    ))}
                  </div>
                ) : rosterError ? (
                  <div
                    className="flex flex-col items-center gap-2 rounded-xl border border-destructive/25 bg-destructive/5 px-3 py-4 text-center"
                    data-testid="sidebar-roster-error"
                    role="alert"
                  >
                    <p className="text-[12.5px] text-destructive">
                      {"机器人列表暂时无法加载"}
                    </p>
                    <Button
                      data-testid="sidebar-roster-retry"
                      disabled={agents.isFetching}
                      onClick={retryRoster}
                      size="xs"
                      type="button"
                      variant="outline"
                    >
                      <IconRefresh className="size-3.5" />
                      {agents.isFetching ? "重试中…" : "重试"}
                    </Button>
                  </div>
                ) : (
                  <>
                    {mainBot ? row(mainBot, true) : null}
                    {mainBot && others.length > 0 ? (
                      <span aria-hidden className="glass-bot-sep" />
                    ) : null}
                    <PresenceList>
                      {others.map((bot, index) => (
                        <PresenceItem key={bot.id} layoutKey={index}>
                          {row(bot, false)}
                        </PresenceItem>
                      ))}
                    </PresenceList>
                    {roster.length === 0 && agents.isSuccess ? (
                      <button
                        className="glass-list-empty"
                        onClick={openCreateBot}
                        type="button"
                      >
                        <IconPlus className="size-4" />
                        {"新建一个机器人"}
                      </button>
                    ) : null}
                  </>
                )}
              </div>
            </div>
          )}
          <SidebarRuntimeModeBar />
          <AccountDock anchorRef={cardRef} />
        </section>
      </SidebarContent>
      <RailSidebarEdge />
    </RailSidebar>
  );
}

const MINI_RAIL_MAC =
  typeof navigator !== "undefined" &&
  /Mac|iPhone|iPad|iPod/.test(navigator.userAgent);

/**
 * 方案 A v9.3 · B 方案收起态（58px 纵轴对齐水晶微轨）：
 * - 彻底移除左侧竖杠；
 * - 顶部 40px 垂直水晶动作胶囊收拢「展开左栏 / 搜索会话 / 新建 AI 伙伴」；
 * - 22px 细分隔线下方为 42px 纵向弹性滑动 GlassLens 圆形透镜轨道（含实时运行小绿点与向右弹出黑胶囊提示）；
 * - 底部放置 36px 圆形账号按钮。
 */
function BotMiniRail({
  bots,
  mainBotId,
  selectedBotId,
  conversationTargetByBot,
  attentionById,
  loading,
  error,
  retrying,
  onRetry,
}: {
  bots: RosterBot[];
  mainBotId: string | null;
  selectedBotId: string | null | undefined;
  conversationTargetByBot: Map<string, BotConversationTarget>;
  attentionById: Map<string, BotAttention>;
  loading: boolean;
  error: boolean;
  retrying: boolean;
  onRetry: () => void;
}) {
  const navigate = useNavigate();
  const sidebar = useOptionalSidebar();
  const trackRef = useRef<HTMLDivElement | null>(null);
  const itemRefs = useRef<Map<string, HTMLAnchorElement>>(new Map());
  const hasMeasuredRef = useRef(false);
  const prevSelectedRef = useRef<string | null | undefined>(selectedBotId);
  const [lens, setLens] = useState<{
    offset: number;
    ready: boolean;
    animate: boolean;
  }>({ offset: 0, ready: false, animate: false });
  const [tip, setTip] = useState<MiniTipState | null>(null);

  const showTip = useCallback((el: HTMLElement, text: string) => {
    const pos = computeMiniTipPos(el.getBoundingClientRect());
    setTip({ text, ...pos });
  }, []);
  const hideTip = useCallback(() => setTip(null), []);

  const measureLens = useCallback(
    (animate: boolean) => {
      const targetId = selectedBotId ?? bots[0]?.id;
      const activeEl = targetId ? itemRefs.current.get(targetId) : undefined;
      if (!activeEl) {
        setLens((prev) =>
          prev.ready ? { ...prev, ready: false, animate: false } : prev,
        );
        return;
      }
      const nextOffset = Math.max(0, activeEl.offsetTop - 3);
      setLens((prev) =>
        prev.ready && prev.offset === nextOffset && prev.animate === animate
          ? prev
          : { offset: nextOffset, ready: true, animate },
      );
    },
    [bots, selectedBotId],
  );

  useLayoutEffect(() => {
    const changed = prevSelectedRef.current !== selectedBotId;
    prevSelectedRef.current = selectedBotId;
    measureLens(hasMeasuredRef.current && changed);
    hasMeasuredRef.current = true;
  }, [measureLens, selectedBotId]);

  useResizeObserver(trackRef, () => measureLens(false));
  useWindowEvent("resize", () => measureLens(false));

  return (
    <nav
      aria-label={"机器人"}
      className="a-mini-rail mini-rail glass-mini-rail"
      data-testid="bot-mini-rail"
      id={rosterIdForScope("app")}
    >
      {/* 顶部 40px 垂直水晶动作胶囊：仅保留高频「展开左栏 / 搜索会话」（隐藏低频新建） */}
      <div className="mini-tool-group" data-testid="mini-tool-group">
        <button
          aria-controls={rosterIdForScope("app")}
          aria-expanded={false}
          aria-label={"展开机器人列表"}
          className="mini-tool-btn"
          data-testid="mini-rail-expand"
          onBlur={hideTip}
          onClick={() => {
            hideTip();
            sidebar?.toggleSidebar();
          }}
          onFocus={(event) => showTip(event.currentTarget, "展开左栏")}
          onPointerEnter={(event) => showTip(event.currentTarget, "展开左栏")}
          onPointerLeave={hideTip}
          type="button"
        >
          <IconLayoutSidebarLeftExpand aria-hidden className="size-[15px]" />
        </button>
        <button
          aria-label={"搜索会话"}
          className="mini-tool-btn"
          data-testid="mini-rail-search"
          onBlur={hideTip}
          onClick={() => {
            hideTip();
            sidebar?.setOpen(true);
            requestSidebarSearchFocus();
          }}
          onFocus={(event) =>
            showTip(
              event.currentTarget,
              MINI_RAIL_MAC ? "搜索会话 ⌘K" : "搜索会话 Ctrl K",
            )
          }
          onPointerEnter={(event) =>
            showTip(
              event.currentTarget,
              MINI_RAIL_MAC ? "搜索会话 ⌘K" : "搜索会话 Ctrl K",
            )
          }
          onPointerLeave={hideTip}
          type="button"
        >
          <IconSearch aria-hidden className="size-[14.5px]" />
        </button>
      </div>

      <div aria-hidden className="mini-divider" />

      {/* 42px 纵向弹性滑动 GlassLens 圆形透镜伙伴轨（可纵向滚动，气泡走 Fixed Portal 永不裁切且不顶飞账号钮） */}
      <div className="mini-rail-list" onScroll={hideTip}>
        {loading ? (
          <div
            aria-busy="true"
            aria-label={"正在加载机器人列表"}
            className="mini-bot-track"
            data-testid="sidebar-mini-skeleton"
            role="status"
          >
            {[0, 1, 2, 3].map((slot) => (
              <Skeleton className="size-9 rounded-full" key={slot} />
            ))}
          </div>
        ) : error ? (
          <button
            aria-label={"重试加载机器人列表"}
            className="mini-tool-btn text-destructive"
            data-testid="sidebar-mini-retry"
            disabled={retrying}
            onBlur={hideTip}
            onClick={() => {
              hideTip();
              onRetry();
            }}
            onFocus={(event) =>
              showTip(event.currentTarget, "加载失败，点击重试")
            }
            onPointerEnter={(event) =>
              showTip(event.currentTarget, "加载失败，点击重试")
            }
            onPointerLeave={hideTip}
            type="button"
          >
            <IconRefresh aria-hidden className="size-4" />
          </button>
        ) : (
          <div
            className="mini-bot-track"
            data-testid="mini-bot-track"
            ref={trackRef}
          >
            <GlassLens
              animate={lens.animate}
              className="mini-lens"
              offset={lens.offset}
              orientation="vertical"
              visible={lens.ready && bots.length > 0}
            />
            {bots.map((bot) => {
              const selected = selectedBotId === bot.id;
              const isMain = mainBotId === bot.id;
              const conversation = conversationTargetByBot.get(bot.id);
              const att = attentionById.get(bot.id);
              const waiting = att ? needsInput(att) : 0;
              const unread = !selected && att ? att.unread > 0 : false;
              const busy = conversation?.channel?.busy ?? false;
              const openChat = (event: React.MouseEvent) => {
                hideTip();
                if (!isPlainClick(event)) return;
                if (!conversation || selected) return;
                event.preventDefault();
                markPendingBot(bot.id);
                const channelId = conversation.channelId;
                startTransition(() => {
                  void navigate({
                    to: "/channel/$channelId",
                    params: { channelId },
                  });
                });
              };
              const setItemRef = (el: HTMLAnchorElement | null) => {
                if (el) itemRefs.current.set(bot.id, el);
                else itemRefs.current.delete(bot.id);
              };
              const tipText = [
                `${bot.name}${isMain ? " ★" : ""}`,
                busy ? "运行中" : bot.title?.trim() || undefined,
              ]
                .filter(Boolean)
                .join(" · ");
              const itemContent = (
                <>
                  <span className="mini-bot-ava-wrap">
                    <ChannelAvatar
                      participantIds={[bot.id]}
                      selected={selected}
                      size={26}
                      working={busy}
                    />
                  </span>
                  {busy ? <span aria-hidden className="mini-live-dot" /> : null}
                  {waiting > 0 ? (
                    <span className="mini-badge">
                      {waiting > 99 ? "99+" : waiting}
                    </span>
                  ) : unread ? (
                    <span aria-hidden className="mini-dot" />
                  ) : null}
                </>
              );
              const linkClass = cn(
                "mini-bot mini-rail-bot glass-mini-bot",
                selected && "on is-on",
              );
              return conversation ? (
                <Link
                  aria-current={selected ? "page" : undefined}
                  aria-label={bot.name}
                  className={linkClass}
                  data-mini-bot={bot.id}
                  key={bot.id}
                  onBlur={hideTip}
                  onClick={openChat}
                  onFocus={(event) => {
                    showTip(event.currentTarget, tipText);
                    prefetchBotChat(bot.id, conversation.channel);
                  }}
                  onPointerEnter={(event) => {
                    showTip(event.currentTarget, tipText);
                    prefetchBotChat(bot.id, conversation.channel);
                  }}
                  onPointerLeave={hideTip}
                  onTouchStart={() =>
                    prefetchBotChat(bot.id, conversation.channel)
                  }
                  params={{ channelId: conversation.channelId }}
                  ref={setItemRef}
                  to="/channel/$channelId"
                >
                  {itemContent}
                </Link>
              ) : (
                <Link
                  aria-current={selected ? "page" : undefined}
                  aria-label={bot.name}
                  className={linkClass}
                  data-mini-bot={bot.id}
                  key={bot.id}
                  onBlur={hideTip}
                  onClick={hideTip}
                  onFocus={(event) => showTip(event.currentTarget, tipText)}
                  onPointerEnter={(event) =>
                    showTip(event.currentTarget, tipText)
                  }
                  onPointerLeave={hideTip}
                  ref={setItemRef}
                  search={{ agent: bot.id }}
                  to="/channel/new"
                >
                  {itemContent}
                </Link>
              );
            })}
          </div>
        )}
      </div>

      <div className="mini-rail-foot">
        <AccountMenu compact />
      </div>
      <MiniTipPortal tip={tip} />
    </nav>
  );
}

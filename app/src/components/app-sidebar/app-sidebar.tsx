import {
  IconArrowsExchange,
  IconDeviceDesktop,
  IconDots,
  IconLayoutDashboard,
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
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import type * as React from "react";
import { memo, useCallback, useMemo, useRef, useState } from "react";
import {
  BotChatMenuItems,
  BotRowComputerChip,
} from "@/components/agents/bot-chat-actions";
import { LazyBotThreadHistoryDialog } from "@/components/agents/bot-thread-history-lazy";
import { ChannelAvatar } from "@/components/channels/avatar";
import { AccountCard, AccountMenu } from "@/components/layout/account-menu";
import { RailSidebar, RailSidebarEdge } from "@/components/layout/rail-sidebar";
import { RosterToggle } from "@/components/layout/roster-toggle";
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
  botConversationTargetsFor,
  type BotConversationTarget,
  hasUnseenActivity,
  latestChannelFor,
} from "@/lib/channels/latest";
import { prefetchBotChat, usePrefetchBotChats } from "@/lib/channels/prefetch";
import {
  type ChannelSummary,
  channelListQueryOptions,
} from "@/lib/channels/queries";
import {
  type ChannelSearchHit,
  highlightParts,
  useChannelMessageSearch,
} from "@/lib/channels/search";
import { useChannelEvents } from "@/lib/channels/use-channel-events";
import {
  afterNextPaint,
  isPlainClick,
  markPendingBot,
  usePendingBot,
} from "@/lib/chat/pending-switch";
import { EASE_OUT, ENTRANCE_SECONDS, usePresenceMount } from "@/lib/motion";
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
import { useSimpleMode } from "@/lib/simple-mode";
import { cn } from "@/lib/utils";
import "../layout/mini-rail.css";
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
    [bot.name, bot.title].some((field) => field?.toLowerCase().includes(needle)),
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
  const shouldReduceMotion = useReducedMotion();
  const now = useRelativeNow();
  // Whether this row is unread, as a boolean, for the same reason `Channel` computes `isOpen`
  // that way: navigating re-renders the rows whose answer changed, not the whole roster.
  const unread = useParams({
    strict: false,
    select: (params) =>
      isUnread(channel, (params as { channelId?: string }).channelId),
  });
  return (
    <motion.div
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
    </motion.div>
  );
}

/** FIX-03 / DOG-04：正文命中行 — 第二行带高亮摘要；有 messageId 时深链 ?message= 滚到该条。 */
function SearchHitRow({
  hit,
  agentIds = [],
  botName,
}: {
  hit: ChannelSearchHit;
  agentIds?: string[];
  /** CB-106：结果里带上机器人名和最近活动时间，不只是会话标题。 */
  botName?: string | undefined;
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
  const closeDrawer = useCloseMobileDrawer();
  return (
    <Link
      className="flex flex-row py-2 px-2 gap-2 items-center w-full rounded-lg transition-colors duration-100 hover:bg-foreground/5"
      onClick={closeDrawer}
      params={{ channelId: hit.channelId }}
      search={message ? { message } : {}}
      to="/channel/$channelId"
    >
      <span className="shrink-0">
        <ChannelAvatar participantIds={agentIds} size={32} />
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex min-w-0 items-baseline gap-2">
          <span className="min-w-0 flex-1 truncate text-[0.9rem] leading-5 font-medium tracking-[-1%]">
            {title}
          </span>
          {meta ? (
            <span
              className="shrink-0 text-[11px] leading-4 text-muted-foreground"
              data-testid="search-hit-meta"
            >
              {meta}
            </span>
          ) : null}
        </span>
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
}: {
  bot: RosterBot;
  selected: boolean;
  main: boolean;
  conversation: BotConversationTarget | undefined;
  attention: BotAttention | undefined;
  onToggleMain: (botId: string, isMain: boolean) => void;
  /** 左栏里还有别的机器人可以接任主机器人。 */
  canReplaceMain?: boolean;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const simpleMode = useSimpleMode();
  const menuMount = usePresenceMount(menuOpen);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [computerOpen, setComputerOpen] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const handleMenuOpenChange = useCallback((nextOpen: boolean) => {
    if (nextOpen) preloadBotDialogs();
    setMenuOpen(nextOpen);
  }, []);
  const resume = useMutation(setBotPausedMutationOptions(queryClient));
  const togglePinned = useMutation(setAgentPinnedMutationOptions(queryClient));
  const waiting = attention ? needsInput(attention) : 0;
  const unread = !selected && attention ? attention.unread > 0 : false;
  const paused = attention?.paused ?? false;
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
    if (!conversation || selected || !isPlainClick(event)) return;
    event.preventDefault();
    markPendingBot(bot.id);
    const channelId = conversation.channelId;
    afterNextPaint(
      () => void navigate({ to: "/channel/$channelId", params: { channelId } }),
    );
  };
  const content = (
    <>
      <span className="glass-bot-ava">
        <ChannelAvatar
          participantIds={[bot.id]}
          selected={selected}
          size={28}
          working={conversation?.channel?.busy ?? false}
        />
        {main ? (
          <span aria-hidden className="glass-bot-star">
            <IconStarFilled className="size-2.5" />
          </span>
        ) : null}
      </span>
      <span className="glass-bot-text">
        <span className="glass-item-t" data-private="">
          {bot.name}
        </span>
        {paused ? (
          <span className="glass-item-s">{"已暂停"}</span>
        ) : !simpleMode && bot.title ? (
          <span className="glass-item-s" data-private="">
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
      {simpleMode ? null : <BotRowComputerChip chat={chat} />}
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
}) {
  const icon = "size-[18px] shrink-0 opacity-80";
  const simpleMode = useSimpleMode();
  const navigate = useNavigate();
  const { botId: panelBotId } = usePanelBot();
  // 菜单离左栏卡片右边 8px、顶边与机器人行齐平（DESIGN.md §34.3），而不是挨着 ⋯ 小按钮压在卡片上。
  const anchor = useMemo(
    () =>
      snapAnchor(openTriggerByLabel(`${bot.name} 机器人菜单`), {
        x: ".glass-side-card, .glass-mini-card",
        y: ".glass-bot-row, .glass-mini-slot",
      }),
    [bot.name],
  );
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
    closeDrawer();
  };
  // 窄窗口（左栏是抽屉、几乎占满窗口）右边放不下：改成贴着机器人行下方弹出、右边与卡片齐平，菜单留在窗口里（DESIGN.md §36.3）。
  const drawer = Boolean(useOptionalSidebar()?.isMobile);
  // M3-11：资料 · 历史对话 · 新话题 · 面板会换页或在聊天页上开窗格，做完收起手机抽屉，否则抽屉盖在上面。
  // 电脑操作… / 设为主 / 更换主 / 恢复运行 / 删除 的对话框挂在机器人行里（抽屉里面），收起抽屉会把它们一起卸掉，所以不关。
  const closeDrawer = useCloseMobileDrawer();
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
            onClick={closeDrawer}
            params={{ agentId: bot.id }}
            to="/bots/$agentId"
          />
        }
      >
        <IconUserCircle className={icon} />
        <span className="min-w-0 flex-1">{"机器人资料"}</span>
      </DropdownMenuItem>
      <BotChatMenuItems agentId={bot.id} chat={chat} onDone={closeDrawer} />
      {simpleMode ? null : (
        <DropdownMenuItem className="glass-mi" onClick={() => void openPanels()}>
          <IconLayoutDashboard className={icon} />
          <span className="min-w-0 flex-1">
            <span className="block">{"面板"}</span>
            <span className="glass-mi-sub">{"它做的仪表盘、列表和小工具"}</span>
          </span>
        </DropdownMenuItem>
      )}
      {!simpleMode && onComputer ? (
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
function HiddenChatBotRow({ known }: { known: Set<string> }) {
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
        <HiddenBotRow bot={bot} chat={current} />
      </div>
    </>
  );
}

function HiddenBotRow({
  bot,
  chat,
}: {
  bot: RosterBot;
  chat: NonNullable<ReturnType<typeof useBotChat>>;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const simpleMode = useSimpleMode();
  const menuMount = usePresenceMount(menuOpen);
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
          {!simpleMode && bot.title ? (
            <span className="glass-item-s" data-private="">
              {bot.title}
            </span>
          ) : null}
        </span>
      </span>
      {simpleMode ? null : <BotRowComputerChip chat={chat} />}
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
  // One socket for the app, opened where the roster is kept live.
  useChannelEvents();
  const search = useSidebarSearch();
  const sidebar = useOptionalSidebar();
  const scrollRoot = useRef<HTMLDivElement>(null);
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
  // 预建 botId → 应打开会话索引，将侧栏渲染从 O(B×C) 线性全扫降至 O(C+B)。
  // 未读会话优先于最新单聊；服务器给出的 unreadChannelId 覆盖未加载分页与群聊。
  const conversationTargetByBot = useMemo(
    () => botConversationTargetsFor(orderedIds, channels.data, attentionById),
    [orderedIds, channels.data, attentionById],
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
    () => new Map((channels.data ?? []).map((channel) => [channel.id, channel])),
    [channels.data],
  );
  const trimmedSearch = search.trim();
  const searching = trimmedSearch.length > 0;
  const matchedBots = searching ? matchingBots(ordered, search) : [];
  const titleMatches = searching
    ? pinnedFirst(matchingChannels(channels.data, search, botNameById))
    : [];
  const contentSearch = useChannelMessageSearch(search);
  const contentHits =
    contentSearch.debouncedQuery === trimmedSearch
      ? (contentSearch.data ?? [])
      : [];
  const contentHitByChannelId = new Map(
    contentHits.map((hit) => [hit.channelId, hit]),
  );
  // 标题命中优先；正文命中与分页外元数据命中补上本地第 1 页没扫到的会话。
  const titleIds = new Set(titleMatches.map((c) => c.id));
  const extraHits = contentHits.filter((hit) => !titleIds.has(hit.channelId));
  const visibleChannels = titleMatches;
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
          error={rosterError}
          knownIds={knownIds}
          conversationTargetByBot={conversationTargetByBot}
          loading={rosterLoading}
          mainBotId={mainBot?.id}
          onRetry={retryRoster}
          onToggleMain={handleToggleMain}
          retrying={agents.isFetching}
          selectedBotId={selectedBotId}
        />
      </RailSidebar>
    );
  }

  return (
    <RailSidebar collapsible="icon" variant="floating" {...props}>
      <SidebarContent
        className="glass-side-full gap-3 overflow-hidden"
        id="chisabot-bot-list"
      >
        <section
          aria-label={searching ? "搜索结果" : "机器人"}
          className="glass-card glass-side-card min-h-0 flex-1"
          data-surface="panel"
        >
          {/* 卡片顶部：搜索会话 + 新建，左栏开关在右上角（手机抽屉里没有开关）。Ctrl K 聚焦搜索。 */}
          <div className="side-search-row">
            <SidebarSearchField />
            <Tooltip>
              <TooltipTrigger
                render={
                  <button
                    aria-label={"新建机器人"}
                    className="glass-list-add"
                    data-surface="inset"
                    onClick={openCreateBot}
                    type="button"
                  />
                }
              >
                <IconPlus className="size-4" />
              </TooltipTrigger>
              <TooltipContent side="right" sideOffset={6}>
                {"新建机器人"}
              </TooltipContent>
            </Tooltip>
            <RosterToggle scope="app" />
          </div>
          {searching ? (
            <div
              className="ch-view-enter flex min-h-0 flex-1 flex-col"
              key="search"
            >
              <div className="glass-sec">
                <span>{`搜索“${trimmedSearch}”`}</span>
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
                            <motion.div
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
                              />
                            </motion.div>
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
                      {extraHits.map((hit) => {
                        const resolvedAgentIds = resolveSearchHitAgentIds(
                          hit,
                          channelById.get(hit.channelId),
                        );
                        return (
                          <motion.div
                            animate={{ opacity: 1 }}
                            aria-selected={false}
                            exit={{ opacity: 0 }}
                            initial={{ opacity: 0 }}
                            role="option"
                            tabIndex={-1}
                            key={`extra-${hit.channelId}-${hit.messageId ?? hit.snippet.slice(0, 12)}`}
                          >
                            <SearchHitRow
                              agentIds={resolvedAgentIds}
                              botName={resolveSearchHitBotName(
                                hit,
                                resolvedAgentIds,
                                botNameById,
                              )}
                              hit={hit}
                            />
                          </motion.div>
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
        </section>
        {/* 账号永远在左栏最底下，单独一张小卡：「我是谁」和「我在用什么」分开。 */}
        <AccountCard />
      </SidebarContent>
      <RailSidebarEdge />
    </RailSidebar>
  );
}

function RailTip({
  label,
  children,
}: {
  label: string;
  children: React.ReactElement;
}) {
  return (
    <Tooltip>
      <TooltipTrigger render={children} />
      <TooltipContent side="right" sideOffset={10}>
        {label}
      </TooltipContent>
    </Tooltip>
  );
}

/**
 * The roster collapsed (Ctrl+B / the toggle at the top of the card): one full-height glass column (DESIGN.md §139).
 * Top a ghost-icon cluster (expand · search · new Bot), middle the scrollable Bot avatars, bottom the account
 * avatar — hairline dividers between the zones, so the rail reads as a single object instead of five floating
 * pieces. The selected Bot carries the same tint/edge as its full row, the main Bot its star, and unread /
 * waiting states a dot.
 */
function BotMiniRail({
  bots,
  knownIds,
  mainBotId,
  selectedBotId,
  conversationTargetByBot,
  attentionById,
  onToggleMain,
  loading,
  error,
  retrying,
  onRetry,
}: {
  bots: RosterBot[];
  knownIds: Set<string>;
  mainBotId: string | undefined;
  selectedBotId: string | null | undefined;
  conversationTargetByBot: Map<string, BotConversationTarget>;
  attentionById: Map<string, BotAttention>;
  onToggleMain: (botId: string, isMain: boolean) => void;
  loading: boolean;
  error: boolean;
  retrying: boolean;
  onRetry: () => void;
}) {
  return (
    <nav aria-label={"机器人"} className="glass-mini" id="chisabot-bot-list">
      <div className="glass-mini-home" data-surface="control">
        <RosterToggle className="glass-mini-toggle" scope="app" />
      </div>
      <div className="glass-card glass-mini-card" data-surface="panel">
        <div className="glass-mini-head">
          <MiniSearchButton />
          <RailTip label={"新建机器人"}>
            <button
              aria-label={"新建机器人"}
              className="glass-mini-act is-primary"
              onClick={openCreateBot}
              type="button"
            >
              <IconPlus className="size-5" />
            </button>
          </RailTip>
        </div>
        <span aria-hidden className="glass-mini-div" />
        <div className="glass-mini-scroll">
          <HiddenChatMiniBot known={knownIds} />
          {loading ? (
            <div
              aria-busy="true"
              aria-label={"正在加载机器人列表"}
              className="flex flex-col items-center gap-2 py-1"
              data-testid="sidebar-mini-skeleton"
              role="status"
            >
              {[0, 1, 2, 3].map((slot) => (
                <Skeleton className="size-9 rounded-full" key={slot} />
              ))}
            </div>
          ) : error ? (
            <div
              className="flex flex-col items-center py-2"
              data-testid="sidebar-mini-error"
              role="alert"
            >
              <RailTip label={"机器人列表加载失败，点击重试"}>
                <button
                  aria-label={"重新加载机器人列表"}
                  className="glass-mini-act text-destructive"
                  data-testid="sidebar-mini-retry"
                  disabled={retrying}
                  onClick={onRetry}
                  type="button"
                >
                  <IconRefresh className="size-4" />
                </button>
              </RailTip>
            </div>
          ) : (
            bots.map((bot) => (
              <MiniBot
                attention={attentionById.get(bot.id)}
                bot={bot}
                canReplaceMain={bot.id === mainBotId && bots.length > 1}
                key={bot.id}
                conversation={conversationTargetByBot.get(bot.id)}
                main={bot.id === mainBotId}
                onToggleMain={onToggleMain}
                selected={selectedBotId === bot.id}
              />
            ))
          )}
        </div>
        <span aria-hidden className="glass-mini-div" />
        <div className="glass-mini-foot">
          <AccountMenu compact />
        </div>
      </div>
    </nav>
  );
}

/**
 * 收起的左栏里的一个机器人头像（DESIGN v4.2）：右键或悬停 / 聚焦时出现的小「⋯」打开和展开行同一个
 * 菜单（BotMenuContent）；选中的机器人「⋯」常显（头像左下角的小徽标）。计算机打开 / 需要你时，
 * 选中的头像左上角有一个圆点（蓝 = 已打开，琥珀 = 需要你）。
 */
const MiniBot = memo(function MiniBot({
  bot,
  selected,
  main,
  conversation,
  attention,
  onToggleMain,
  canReplaceMain = false,
}: {
  bot: RosterBot;
  selected: boolean;
  main: boolean;
  conversation: BotConversationTarget | undefined;
  attention: BotAttention | undefined;
  onToggleMain: (botId: string, isMain: boolean) => void;
  canReplaceMain?: boolean;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const simpleMode = useSimpleMode();
  const menuMount = usePresenceMount(menuOpen);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [computerOpen, setComputerOpen] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const handleMenuOpenChange = useCallback((nextOpen: boolean) => {
    if (nextOpen) preloadBotDialogs();
    setMenuOpen(nextOpen);
  }, []);
  const resume = useMutation(setBotPausedMutationOptions(queryClient));
  const togglePinned = useMutation(setAgentPinnedMutationOptions(queryClient));
  const chat = useBotChat(bot.id);
  // 正在切到别的机器人时，旧对话登记的控件不再让这一行亮着（FIX-PLAN F0）。
  const pendingBot = usePendingBot();
  const lit =
    selected ||
    (Boolean(chat) && (pendingBot === null || pendingBot === bot.id));
  const navigate = useNavigate();
  const openChat = (event: React.MouseEvent) => {
    if (!conversation || selected || !isPlainClick(event)) return;
    event.preventDefault();
    markPendingBot(bot.id);
    const channelId = conversation.channelId;
    afterNextPaint(
      () => void navigate({ to: "/channel/$channelId", params: { channelId } }),
    );
  };
  const waiting = attention ? needsInput(attention) : 0;
  const unread = !selected && attention ? attention.unread > 0 : false;
  const paused = attention?.paused ?? false;
  const label = main
    ? `${bot.name}（主机器人）`
    : bot.pinned
      ? `${bot.name}（已固定）`
      : bot.name;
  const computer =
    chat?.canComputer && (chat.needsYou || chat.computerOpen)
      ? chat.needsYou
        ? "needs"
        : "open"
      : null;
  const inner = (
    <>
      <ChannelAvatar
        participantIds={[bot.id]}
        selected={selected}
        size={36}
        working={conversation?.channel?.busy ?? false}
      />
      {main ? (
        <span aria-hidden className="glass-bot-star">
          <IconStarFilled className="size-2.5" />
        </span>
      ) : null}
      {waiting > 0 ? (
        <span className="glass-mini-badge">{waiting}</span>
      ) : unread ? (
        <span aria-hidden className="glass-mini-dot" />
      ) : null}
    </>
  );
  const linkClass = cn("glass-mini-bot", lit && "is-on");
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: 容器只代理指针 / 右键 / 双击事件，键盘入口在内部的链接和按钮上
    <div
      className={cn("glass-mini-slot", lit && "is-on", menuOpen && "menu-open")}
      onContextMenu={(event) => {
        event.preventDefault();
        handleMenuOpenChange(true);
      }}
    >
      <RailTip label={label}>
        {conversation ? (
          <Link
            aria-current={selected ? "page" : undefined}
            aria-label={label}
            className={linkClass}
            onClick={openChat}
            onFocus={() => prefetchBotChat(bot.id, conversation.channel)}
            onPointerEnter={() => prefetchBotChat(bot.id, conversation.channel)}
            onTouchStart={() => prefetchBotChat(bot.id, conversation.channel)}
            params={{ channelId: conversation.channelId }}
            to="/channel/$channelId"
          >
            {inner}
          </Link>
        ) : (
          <Link
            aria-current={selected ? "page" : undefined}
            aria-label={label}
            className={linkClass}
            onClick={openChat}
            search={{ agent: bot.id }}
            to="/channel/new"
          >
            {inner}
          </Link>
        )}
      </RailTip>
      {!simpleMode && computer ? (
        <span
          className={cn("glass-mini-comp", computer === "needs" && "is-needs")}
          role="img"
          aria-label={computer === "needs" ? "计算机需要你" : "计算机已打开"}
          title={computer === "needs" ? "计算机需要你" : "计算机已打开"}
        />
      ) : null}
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
              className="glass-mini-more"
              title={"机器人菜单"}
              type="button"
            />
          }
        >
          <IconDots className="size-3" />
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
 * 收起的左栏里「当前对话」的隐藏机器人（例如浏览器机器人）：和展开时的 HiddenChatBotRow 对应，放在头像列最上面，
 * 下面一道细分隔线和普通机器人隔开。和 MiniBot 一样右键或「⋯」徽标打开同一个菜单（BotMenuContent），
 * 计算机打开 / 需要你时左上角有圆点。它就是当前对话，所以头像本身不是链接。
 */
function HiddenChatMiniBot({ known }: { known: Set<string> }) {
  const current = useCurrentBotChat();
  const agents = useQuery(agentListQueryOptions());
  const [menuOpen, setMenuOpen] = useState(false);
  const simpleMode = useSimpleMode();
  const menuMount = usePresenceMount(menuOpen);
  if (!current || known.has(current.agentId)) return null;
  const profile = agents.data?.find((a) => a.id === current.agentId);
  const bot: RosterBot = {
    id: current.agentId,
    name: profile?.name ?? current.fallbackName ?? "",
    title: profile?.title ?? null,
  };
  const label = `当前对话：${bot.name}`;
  const computer =
    current.canComputer && (current.needsYou || current.computerOpen)
      ? current.needsYou
        ? "needs"
        : "open"
      : null;
  return (
    <>
      {/* biome-ignore lint/a11y/noStaticElementInteractions: 容器只代理指针 / 右键 / 双击事件，键盘入口在内部的链接和按钮上 */}
      <div
        className={cn("glass-mini-slot is-on", menuOpen && "menu-open")}
        data-hidden-chat-bot=""
        onContextMenu={(event) => {
          event.preventDefault();
          setMenuOpen(true);
        }}
      >
        <RailTip label={label}>
          <span
            aria-current="page"
            aria-label={label}
            className="glass-mini-bot is-on"
            role="img"
          >
            <ChannelAvatar participantIds={[bot.id]} selected size={36} />
          </span>
        </RailTip>
        {!simpleMode && computer ? (
          <span
            className={cn(
              "glass-mini-comp",
              computer === "needs" && "is-needs",
            )}
            role="img"
            aria-label={computer === "needs" ? "计算机需要你" : "计算机已打开"}
            title={computer === "needs" ? "计算机需要你" : "计算机已打开"}
          />
        ) : null}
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
                className="glass-mini-more"
                title={"机器人菜单"}
                type="button"
              />
            }
          >
            <IconDots className="size-3" />
          </DropdownMenuTrigger>
          {menuMount.mounted ? (
            <BotMenuContent
              bot={bot}
              chat={current}
              conversationChannelId={undefined}
              main={null}
              onComputer={null}
              onDelete={() => {}}
              onResume={() => {}}
              onToggleMain={null}
              paused={false}
            />
          ) : null}
        </DropdownMenu>
      </div>
      <span aria-hidden className="glass-mini-sep" />
    </>
  );
}

/** 收起的左栏：搜索变成顶部图标组里的一格，点它（或 Ctrl K）先展开左栏再聚焦搜索框。 */
function MiniSearchButton() {
  const sidebar = useOptionalSidebar();
  return (
    <RailTip label={"搜索会话（Ctrl K）"}>
      <button
        aria-label={"搜索会话"}
        className="glass-mini-act"
        onClick={() => {
          sidebar?.setOpen(true);
          requestSidebarSearchFocus();
        }}
        type="button"
      >
        <IconSearch className="size-[18px]" />
      </button>
    </RailTip>
  );
}

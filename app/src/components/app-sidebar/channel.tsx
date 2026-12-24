import {
  IconPin,
  IconPinnedOff,
  IconShare2,
  IconTrash,
} from "@tabler/icons-react";
import {
  type InfiniteData,
  useMutation,
  useQueryClient,
} from "@tanstack/react-query";
import { Link, useNavigate, useParams } from "@tanstack/react-router";
import { memo, useState } from "react";
import { LazyExportShareDialog } from "@/components/channels/export-share-dialog-lazy";
import { Button } from "@/components/ui/button";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useCloseMobileDrawer } from "@/components/ui/sidebar";
import { agentListQueryOptions } from "@/lib/agents/queries";
import { botAttentionQueryOptions } from "@/lib/bot-lifecycle/queries";
import { setChannelPinnedMutationOptions } from "@/lib/channels/mutations";
import {
  findLinkedSchedulesForChannel,
  getOptimisticDeletedChannelIds,
  getSidebarChannelOrderSnapshot,
  pickFallbackChannelAfterDelete,
  stageOptimisticChannelDelete,
  useOptimisticDeletedChannelIds,
} from "@/lib/channels/optimistic-delete";
import {
  type AgentChannel,
  type ChannelPage,
  channelFromRoster,
  channelKeys,
} from "@/lib/channels/queries";
import { useT } from "@/lib/i18n";
import { scheduleKeys, schedulesQueryOptions } from "@/lib/schedules";
import type { MessageListEmphasis } from "@/lib/settings/message-list";
import { useTypedReveal } from "@/lib/typed-reveal";
import type { ScheduleView } from "../../../../shared/schedules";
import { ChannelItemContent } from "./channel-item-content";

/**
 * Memoized roster row. `use-channel-events` preserves unchanged row identity, and
 * `content-visibility` keeps off-screen rows cheap without virtualization.
 *
 * Right-click opens Pin, Share, and Delete. Ordinary channels hide optimistically with an 8-second
 * Undo toast; channels bound to active/paused schedules ask for confirmation first.
 */
export const Channel = memo(function Channel({
  channelId,
  threadId,
  participantIds,
  name,
  summary,
  lastMessage,
  lastMessageAt,
  pinned,
  unread,
  busy,
  emphasis,
}: {
  channelId: string;
  threadId?: string;
  participantIds: string[];
  name: string;
  /** What the conversation is about, once named. The channel name only says which Bot it is. */
  summary?: string;
  /** Used as the thread title until the conversation has been named. */
  lastMessage?: string;
  lastMessageAt?: string;
  pinned: boolean;
  unread: boolean;
  busy: boolean;
  emphasis: MessageListEmphasis;
}) {
  const t = useT();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const closeDrawer = useCloseMobileDrawer();
  const optimisticDeletedIds = useOptimisticDeletedChannelIds();
  // Whether this row's channel is the one on screen, as a boolean, so navigating between
  // channels re-renders the two rows whose answer changed rather than the whole roster.
  const isOpen = useParams({
    strict: false,
    select: (params) =>
      (params as { channelId?: string }).channelId === channelId,
  });
  /* Types in only on arrival; an already-named row draws it outright. */
  const revealed = useTypedReveal(summary);
  const threadTitle = revealed.text || lastMessage || t("channel.newChat");
  const setPinned = useMutation(setChannelPinnedMutationOptions(queryClient));
  const [linkedSchedules, setLinkedSchedules] = useState<ScheduleView[] | null>(
    null,
  );
  const [checkingSchedules, setCheckingSchedules] = useState(false);
  const [exportShareOpen, setExportShareOpen] = useState(false);
  const hasMessages = Boolean(lastMessageAt);
  /**
   * Why a pin did not take, said on the row it was asked of.
   */
  const [pinProblem, setPinProblem] = useState<string | null>(null);

  if (optimisticDeletedIds.has(channelId)) {
    return null;
  }

  const resolveThreadId = (): string | undefined =>
    threadId ??
    channelFromRoster(queryClient, channelId)?.threadId ??
    queryClient.getQueryData<AgentChannel>(channelKeys.detail(channelId))
      ?.threadId;

  const executeOptimisticDelete = () => {
    let fallbackTarget: ReturnType<
      typeof pickFallbackChannelAfterDelete
    > | null = null;

    if (isOpen) {
      const listCache = queryClient.getQueryData<InfiniteData<ChannelPage>>(
        channelKeys.list(),
      );
      const snap = getSidebarChannelOrderSnapshot();
      const allChannels = listCache
        ? listCache.pages.flatMap((page) => page.channels)
        : snap.orderedChannels;

      const cachedAgents = queryClient.getQueryData(
        agentListQueryOptions().queryKey,
      );
      const orderedBotIds =
        snap.orderedBotIds.length > 0
          ? snap.orderedBotIds
          : (cachedAgents ?? []).filter((b) => !b.hidden).map((b) => b.id);
      const knownBotIds =
        snap.knownBotIds && snap.knownBotIds.size > 0
          ? snap.knownBotIds
          : cachedAgents
            ? new Set(cachedAgents.filter((b) => !b.hidden).map((b) => b.id))
            : undefined;
      const cachedAttention = queryClient.getQueryData(
        botAttentionQueryOptions().queryKey,
      );
      const attentionByBotId =
        snap.attentionByBotId ??
        (cachedAttention
          ? new Map(cachedAttention.map((item) => [item.agentId, item]))
          : undefined);

      fallbackTarget = pickFallbackChannelAfterDelete({
        deletedChannelId: channelId,
        channels: allChannels,
        excludedChannelIds: getOptimisticDeletedChannelIds(),
        deletedAgentIds: participantIds,
        orderedBotIds,
        attentionByBotId,
        knownBotIds,
      });
    }

    stageOptimisticChannelDelete({
      channelId,
      queryClient,
    });

    if (fallbackTarget) {
      if (fallbackTarget.to === "/channel/$channelId") {
        void navigate({
          to: "/channel/$channelId",
          params: fallbackTarget.params,
        });
      } else if (fallbackTarget.to === "/channel/new") {
        void navigate({
          to: "/channel/new",
          search: fallbackTarget.search,
        });
      } else {
        void navigate({ to: "/" });
      }
    }
  };

  const handleRequestDelete = async () => {
    if (checkingSchedules) return;
    const resolvedThreadId = resolveThreadId();
    const cachedSchedules = queryClient.getQueryData<ScheduleView[]>(
      scheduleKeys.all,
    );

    if (cachedSchedules !== undefined) {
      const linked = findLinkedSchedulesForChannel(cachedSchedules, {
        channelId,
        threadId: resolvedThreadId,
      });
      if (linked.length > 0) {
        setLinkedSchedules(linked);
        return;
      }
      executeOptimisticDelete();
      return;
    }

    setCheckingSchedules(true);
    try {
      const fetched = await queryClient
        .fetchQuery(schedulesQueryOptions())
        .catch(() => [] as ScheduleView[]);
      const linked = findLinkedSchedulesForChannel(fetched, {
        channelId,
        threadId: resolvedThreadId,
      });
      if (linked.length > 0) {
        setLinkedSchedules(linked);
        return;
      }
    } finally {
      setCheckingSchedules(false);
    }

    executeOptimisticDelete();
  };

  return (
    <>
      <ContextMenu
        onOpenChange={(open) => {
          if (
            open &&
            queryClient.getQueryData(scheduleKeys.all) === undefined
          ) {
            void queryClient
              .prefetchQuery(schedulesQueryOptions())
              .catch(() => undefined);
          }
        }}
      >
        <ContextMenuTrigger>
          <Link
            to="/channel/$channelId"
            params={{ channelId }}
            // M3-1：手机抽屉里点会话行（含搜索结果里的本地命中）要收起抽屉，否则抽屉盖在新会话上。
            onClick={closeDrawer}
            className="flex flex-row py-2 px-2 gap-2 items-center w-full rounded-lg transition-colors duration-100 hover:bg-foreground/5 [contain-intrinsic-size:auto_3.25rem] [content-visibility:auto]"
            activeProps={{
              className: "bg-foreground/5",
            }}
          >
            <ChannelItemContent
              participantIds={participantIds}
              name={name}
              title={summary || lastMessage || t("channel.newChat")}
              displayedTitle={threadTitle}
              lastMessageAt={lastMessageAt}
              emphasis={emphasis}
              busy={busy}
              selected={isOpen}
              unread={unread}
              pinned={pinned}
              revealing={revealed.typing}
            />
          </Link>
        </ContextMenuTrigger>
        <ContextMenuContent>
          <ContextMenuItem
            onClick={() => {
              setPinProblem(null);
              setPinned.mutate(
                { channelId, pinned: !pinned },
                { onError: (thrown) => setPinProblem(thrown.message) },
              );
            }}
          >
            {pinned ? <IconPinnedOff /> : <IconPin />}
            {pinned ? t("channel.unpin") : t("channel.pin")}
          </ContextMenuItem>
          <ContextMenuItem
            disabled={!hasMessages}
            onClick={() => setExportShareOpen(true)}
          >
            <IconShare2 />
            {hasMessages
              ? t("channel.exportShare")
              : t("channel.exportShareEmpty")}
          </ContextMenuItem>
          <ContextMenuItem
            disabled={checkingSchedules}
            variant="destructive"
            onClick={() => {
              void handleRequestDelete();
            }}
          >
            <IconTrash />
            {t("channel.delete")}
          </ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>
      {pinProblem ? (
        <p className="px-2 pb-1 text-destructive text-xs" role="alert">
          {pinProblem}
        </p>
      ) : null}
      <Dialog
        onOpenChange={(open) => {
          if (!open) setLinkedSchedules(null);
        }}
        open={Boolean(linkedSchedules && linkedSchedules.length > 0)}
      >
        <DialogContent data-testid="channel-linked-schedules-dialog">
          <DialogHeader>
            <DialogTitle>{t("channel.linkedSchedulesTitle")}</DialogTitle>
            <DialogDescription>
              {t("channel.linkedSchedulesDesc", {
                count: linkedSchedules?.length ?? 0,
              })}
            </DialogDescription>
          </DialogHeader>
          {linkedSchedules && linkedSchedules.length > 0 ? (
            <ul
              aria-label={t("channel.linkedSchedulesAria")}
              className="max-h-48 space-y-1.5 overflow-y-auto rounded-lg border border-border/60 bg-muted/30 px-3 py-2 text-sm"
              data-testid="channel-linked-schedules-list"
            >
              {linkedSchedules.map((item) => (
                <li
                  className="flex items-center justify-between gap-2"
                  data-testid="channel-linked-schedule-item"
                  key={item.id}
                >
                  <span className="min-w-0 flex-1 truncate font-medium text-foreground">
                    {item.title}
                  </span>
                  <span className="shrink-0 text-xs text-muted-foreground">
                    {item.status === "paused"
                      ? t("channel.pausedSuffix", { schedule: item.schedule })
                      : item.schedule}
                  </span>
                </li>
              ))}
            </ul>
          ) : null}
          <DialogFooter>
            <Button
              onClick={() => setLinkedSchedules(null)}
              size="sm"
              type="button"
              variant="ghost"
            >
              {t("common.cancel")}
            </Button>
            <Button
              data-testid="confirm-delete-linked-channel"
              onClick={() => {
                setLinkedSchedules(null);
                executeOptimisticDelete();
              }}
              size="sm"
              type="button"
              variant="destructive"
            >
              {t("channel.confirmDelete")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <LazyExportShareDialog
        channelId={channelId}
        channelTitle={summary || lastMessage || name}
        isEmpty={!hasMessages}
        onOpenChange={setExportShareOpen}
        open={exportShareOpen}
      />
    </>
  );
});

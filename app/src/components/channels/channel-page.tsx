import {
  type InfiniteData,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { memo, useCallback, useLayoutEffect, useRef, useState } from "react";
import { RegisterBotChat } from "@/components/agents/bot-chat-actions";
import { LazyBotThreadHistoryDialog } from "@/components/agents/bot-thread-history-lazy";
import { hasUnseenActivity } from "@/components/app-sidebar/app-sidebar";
import { BotPausedBanner } from "@/components/bot-profile/pause-banner";
import { ChannelChat } from "@/components/channels/channel-chat";
import { LazyExportShareDialog } from "@/components/channels/export-share-dialog-lazy";
import { MessageFind } from "@/components/channels/message-find";
import type { PendingSideQuestion } from "@/components/channels/side-chat-drawer";
import { TopicTitle } from "@/components/channels/topic-title";
import { ScopedErrorBoundary } from "@/components/crash-recovery-card";
import { DetailPanel } from "@/components/layout/detail-panel";
import { useKeptSlot } from "@/components/layout/keep-alive";
import { FilePathContextMenu } from "@/components/rich-previews/rich-previews";
import { Button } from "@/components/ui/button";
import { lazyPart } from "@/components/ui/lazy-part";
import { ErrorCard } from "@/components/ui/skyglass";
import { useElementEvent, useExternalConnection } from "@/hooks";
import {
  isChannelDeleted,
  useIsChannelOrBotDeleted,
} from "@/lib/agents/deleted-guard";
import {
  holdDraftChannel,
  releasedDraftRedirect,
} from "@/lib/channels/draft-channel";
import { markChannelReadMutationOptions } from "@/lib/channels/mutations";
import { useOpenThread } from "@/lib/channels/open-thread";
import {
  type AgentChannel,
  type ChannelPage as ChannelListPage,
  channelFromRoster,
  channelListQueryOptions,
  channelQueryOptions,
} from "@/lib/channels/queries";
import { setBotUi, setThreadUi, threadUi } from "@/lib/chat/ui-memory";
import { useBotComputerTab } from "@/lib/chat/use-bot-computer";
import {
  type FileCopyTargets,
  parseWorkspaceDownloadUrl,
  resolveFileCopyTargets,
} from "@/lib/chat/workspace-links";
import { useComputerActivityJump } from "@/lib/computers/auto-watch";
import {
  FilePreviewHost,
  isPreviewableFile,
  tryOpenInFilePreviewHost,
  useFilePreviewState,
} from "@/lib/file-preview-store";
import { markKeyboardFocus } from "@/lib/focus-modality";
import { useT } from "@/lib/i18n";
import { useMarkBotHidden } from "@/lib/kept-visible";
import { restampOverlayMarker } from "@/lib/overlay-back";
import {
  clearDynamicPageTitle,
  formatPageTitle,
  setDynamicPageTitle,
} from "@/lib/page-title";

/*
 * 机器人资料窗格（?settings=true）、多机器人群聊、分支侧栏（?side=true）不进入单聊首屏闭包，
 * 按需加载，剥离 agent-profile / devices / pair-phone / group-chat-view / side-chat-drawer 等非单聊首屏代码。
 */
const LazyAgentProfile = lazyPart(() =>
  import("@/components/agents/agent-profile").then((m) => m.AgentProfile),
);
const LazyGroupChatView = lazyPart(() =>
  import("@/components/channels/group-chat-view").then((m) => m.GroupChatView),
);
const LazySideChatDrawer = lazyPart(() =>
  import("@/components/channels/side-chat-drawer").then(
    (m) => m.SideChatDrawer,
  ),
);
const LazyFilePreviewDrawer = lazyPart(() =>
  import("@/components/rich-previews/file-preview-drawer").then(
    (m) => m.FilePreviewDrawer,
  ),
);

export type ChannelPageProps = {
  channelId: string;
  settings?: boolean;
  watch?: boolean;
  side?: boolean;
  /** 地址正停在这个聊天上。藏起来时（在设置等页面）不写地址、不标已读、不占左栏「⋯」和快捷键。 */
  visible: boolean;
  /** 每次从藏着变回看得见时加一：地址在离开期间变了（比如 `?watch` 没带回来）不当作「用户关掉了」。 */
  epoch: number;
};

/**
 * 一段聊天的整页（聊天列 + 机器人设置窗格 + 历史对话 + 暂停横幅）。由外壳的 `KeepAliveStage` 挂着，
 * 离开聊天时不卸载（DESIGN.md §98）。
 *
 * `memo`：外壳（`AuthedShell` → `ChatStage`）跟着地址的 pathname 重画，每换一页（打开 / 关闭设置、切分类）
 * 都会带着这一整页和下面的聊天列表、输入框重画一遍，而这里的 props 全是原始值、根本没变。关设置时 4× 降速下
 * 这一遍约 10ms 的渲染 + 提交。只有 `visible` / `epoch` / 地址参数真的变了才重画。
 */
export const ChannelPage = memo(function ChannelPage({
  channelId,
  settings,
  watch,
  side,
  visible,
  epoch,
}: ChannelPageProps) {
  const t = useT();
  const queryClient = useQueryClient();
  /*
   * 左栏里点过来的对话，左栏的列表里已经有它（DESIGN.md §83）：先用那一行画聊天，详情读到再换上，
   * 不再空白等一次 `/api/channels/:id`。
   */
  const channel = useQuery({
    ...channelQueryOptions(channelId),
    enabled: Boolean(channelId) && !isChannelDeleted(channelId),
    placeholderData: () => channelFromRoster(queryClient, channelId),
  });
  const keptSlot = useKeptSlot();
  const activeThreadId = channel.data?.threadId;
  useLayoutEffect(() => {
    if (!keptSlot || !activeThreadId) return;
    return keptSlot.registerThreadId(activeThreadId);
  }, [keptSlot, activeThreadId]);
  const navigate = useNavigate({ from: "/channel/$channelId" });
  /** 藏着的时候（DESIGN.md §98），地址属于别的页面：这里不改地址。 */
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const isSettingsOpen = settings === true;
  const isSideOpen = side === true;
  // 首次打开侧栏后保持挂载以平滑完成收起动画；未打开过前不触发 chunk 下载。
  const [sideEverOpened, setSideEverOpened] = useState(isSideOpen);
  if (isSideOpen && !sideEverOpened) setSideEverOpened(true);
  const isGroupChannel = (channel.data?.agentIds.length ?? 0) > 1;
  /**
   * 单机器人对话按左栏记住的 Bot 预填首帧（DESIGN.md §88）；多机器人群聊不绑定单个 Bot 的右侧设置或计算机面板。
   */
  const channelAgentId =
    channel.data && channel.data.agentIds.length === 1
      ? channel.data.agentIds[0]
      : undefined;
  const agentId = isGroupChannel
    ? undefined
    : (channelAgentId ?? threadUi(channelId)?.agent);
  const entityDeleted = useIsChannelOrBotDeleted(channelId, agentId);
  useExternalConnection(
    channelAgentId ? `${channelId}\0${channelAgentId}` : false,
    () => {
      if (channelAgentId && threadUi(channelId)?.agent !== channelAgentId)
        setThreadUi(channelId, { agent: channelAgentId });
    },
  );

  // 新话题页上加附件时建的草稿对话（A1）：没发就离开（这一页卸载）时删掉，见 `draft-channel.ts`。
  useExternalConnection(channelId || "__channel__", () =>
    holdDraftChannel(channelId),
  );

  /*
   * 本标签页回收过的草稿对话（二轮复审）：再打开它（后退、旧地址）拿到 404 时，不显示「找不到这段对话」，
   * 用 replace 静默换成这个机器人的新话题页。别的 404 照旧显示错误卡。
   */
  const releasedAgent = channel.error
    ? releasedDraftRedirect(channelId, channel.error)
    : null;
  useExternalConnection(
    visible && releasedAgent ? `${releasedAgent}\0` : false,
    () => {
      if (!visible || !releasedAgent) return;
      void navigate({
        to: "/channel/new",
        search: { agent: releasedAgent, topic: "new" },
        replace: true,
      });
    },
  );

  // 藏着时，全局的组件授权轮询不再为这个机器人跑（DESIGN.md §98.3）。
  useMarkBotHidden(agentId, !visible);

  // 右栏临时打开浏览器或文件，原来的动态或面板选择由 Bot 单独保存。
  const writeWatch = useCallback(
    (open: boolean, replace: boolean) => {
      if (!visibleRef.current) return;
      void navigate({
        search: (previous) => ({ ...previous, watch: open ? true : undefined }),
        replace,
      }).then(() => {
        if (replace) restampOverlayMarker();
      });
    },
    [navigate],
  );
  const [isWatching, setWatching, computerAvailable] = useBotComputerTab(
    agentId,
    watch,
    writeWatch,
    epoch,
  );
  useComputerActivityJump(visible && Boolean(agentId), isWatching, setWatching);
  // 「历史对话」（DESIGN.md §42.6 / §68）：这个机器人的所有对话（频道的、旧 `/bot` 的），点一条在这里打开。
  const [historyOpen, setHistoryOpen] = useState(false);
  const [exportShareOpen, setExportShareOpen] = useState(false);
  // 离开聊天时收起弹窗：它画在 body 上，不跟着聊天藏起来。
  if (!visible && historyOpen) setHistoryOpen(false);
  if (!visible && exportShareOpen) setExportShareOpen(false);
  const hasChannelMessages = Boolean(channel.data?.lastMessageAt);
  useExternalConnection(
    visible && channelAgentId && !entityDeleted && hasChannelMessages
      ? `${channelAgentId}\0${channelId}`
      : false,
    () => setBotUi(channelAgentId, { lastChannelId: channelId }),
  );
  const openThread = useOpenThread();
  const [mainBusy, setMainBusy] = useState(false);
  const [pendingSideQuestion, setPendingSideQuestion] =
    useState<PendingSideQuestion | null>(null);
  const sideQuestionSeqRef = useRef(0);
  const clearPendingSideQuestion = useCallback(() => {
    setPendingSideQuestion(null);
  }, []);
  const setSideOpen = useCallback(
    (open: boolean) => {
      if (!visibleRef.current) return;
      void navigate({
        search: (previous) => ({ ...previous, side: open ? true : undefined }),
      });
    },
    [navigate],
  );
  const handleOpenSideChat = useCallback(
    (initialQuestion?: string) => {
      const trimmed = initialQuestion?.trim();
      if (trimmed) {
        sideQuestionSeqRef.current += 1;
        setPendingSideQuestion({
          id: sideQuestionSeqRef.current,
          text: trimmed,
        });
      }
      setSideOpen(true);
    },
    [setSideOpen],
  );

  const handleDismissSideError = useCallback(() => {
    setSideOpen(false);
  }, [setSideOpen]);

  const handleCloseDetail = useCallback(() => {
    if (visibleRef.current)
      void navigate({
        search: (previous) => ({ ...previous, settings: undefined }),
      });
  }, [navigate]);

  const { state: filePreviewState, closeAll: closeAllPreviews } =
    useFilePreviewState(channelId);
  const hasPreviewTabs = filePreviewState.tabs.length > 0;
  const [prevSettingsProp, setPrevSettingsProp] = useState(isSettingsOpen);
  const [preferFilesOverSettings, setPreferFilesOverSettings] = useState(false);
  if (prevSettingsProp !== isSettingsOpen) {
    setPrevSettingsProp(isSettingsOpen);
    setPreferFilesOverSettings(false);
  }

  useLayoutEffect(() => {
    if (isSettingsOpen && !preferFilesOverSettings && hasPreviewTabs) {
      closeAllPreviews();
    }
  }, [
    closeAllPreviews,
    hasPreviewTabs,
    isSettingsOpen,
    preferFilesOverSettings,
  ]);

  const handleFilePreviewOpened = useCallback(() => {
    if (isSettingsOpen) {
      setPreferFilesOverSettings(true);
      if (visibleRef.current) {
        void navigate({
          search: (previous) => ({ ...previous, settings: undefined }),
        });
      }
    }
  }, [isSettingsOpen, navigate]);

  const canShowBotSettings = !isGroupChannel && agentId !== undefined;
  const showFilePreviewPane =
    hasPreviewTabs && (!isSettingsOpen || preferFilesOverSettings);
  const showSettingsPane =
    !showFilePreviewPane && isSettingsOpen && canShowBotSettings;

  const handleCloseActiveDetail = useCallback(() => {
    if (showFilePreviewPane) {
      closeAllPreviews();
    }
    if (isSettingsOpen && visibleRef.current) {
      void navigate({
        search: (previous) => ({ ...previous, settings: undefined }),
      });
    }
  }, [closeAllPreviews, isSettingsOpen, navigate, showFilePreviewPane]);

  const channelStageRef = useRef<HTMLDivElement | null>(null);
  const [delegatedMenu, setDelegatedMenu] = useState<{
    open: boolean;
    point: { x: number; y: number };
    targets: FileCopyTargets | null;
    opener: HTMLElement | null;
  }>({
    open: false,
    point: { x: 0, y: 0 },
    targets: null,
    opener: null,
  });

  useElementEvent(channelStageRef, "click", (event) => {
    if (
      event.defaultPrevented ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    ) {
      return;
    }
    const anchor =
      event.target instanceof Element
        ? event.target.closest<HTMLAnchorElement>("a[href]")
        : null;
    if (!anchor || anchor.closest(".rp-file, [data-workspace-chip]")) return;
    const rawHref = anchor.getAttribute("href") ?? anchor.href;
    const parsed = parseWorkspaceDownloadUrl(rawHref);
    if (!parsed) return;
    if (
      isPreviewableFile({
        url: parsed.canonicalUrl,
        name: parsed.fileName,
      }) &&
      tryOpenInFilePreviewHost(
        {
          url: parsed.canonicalUrl,
          name: parsed.fileName,
          canonicalPath: parsed.workspacePath,
        },
        {
          sourceElement: anchor,
          preferredScopeKey: channelId,
        },
      )
    ) {
      event.preventDefault();
    }
  });

  useElementEvent(channelStageRef, "contextmenu", (event) => {
    if (event.defaultPrevented) return;
    const anchor =
      event.target instanceof Element
        ? event.target.closest<HTMLAnchorElement>("a[href]")
        : null;
    if (!anchor || anchor.closest(".rp-file, [data-workspace-chip]")) return;
    const rawHref = anchor.getAttribute("href") ?? anchor.href;
    const parsed = parseWorkspaceDownloadUrl(rawHref);
    if (!parsed) return;
    event.preventDefault();
    event.stopPropagation();
    setDelegatedMenu({
      open: true,
      point: { x: event.clientX, y: event.clientY },
      targets: resolveFileCopyTargets({
        url: parsed.canonicalUrl,
        name: parsed.fileName,
        workspacePath: parsed.workspacePath,
      }),
      opener: anchor,
    });
  });

  useElementEvent(channelStageRef, "keydown", (event) => {
    if (
      event.defaultPrevented ||
      !(event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey))
    ) {
      return;
    }
    const anchor =
      event.target instanceof Element
        ? event.target.closest<HTMLAnchorElement>("a[href]")
        : null;
    if (!anchor || anchor.closest(".rp-file, [data-workspace-chip]")) return;
    const rawHref = anchor.getAttribute("href") ?? anchor.href;
    const parsed = parseWorkspaceDownloadUrl(rawHref);
    if (!parsed) return;
    markKeyboardFocus(anchor.ownerDocument);
    event.preventDefault();
    event.stopPropagation();
    const bounds = anchor.getBoundingClientRect();
    setDelegatedMenu({
      open: true,
      point: { x: bounds.left, y: bounds.bottom },
      targets: resolveFileCopyTargets({
        url: parsed.canonicalUrl,
        name: parsed.fileName,
        workspacePath: parsed.workspacePath,
      }),
      opener: anchor,
    });
  });

  const channelHeading = channel.data?.name?.trim() || t("channelPage.chat");
  const liveChannelName = channel.data?.name?.trim();

  useExternalConnection(
    !entityDeleted && visible && liveChannelName
      ? `${channelId}\0${liveChannelName}`
      : false,
    () => {
      if (!liveChannelName) return;
      const channelPath = `/channel/${channelId}`;
      setDynamicPageTitle({
        pathname: channelPath,
        title: formatPageTitle(liveChannelName),
      });
      return () => {
        clearDynamicPageTitle(channelPath);
      };
    },
  );

  // Bot 或其直连频道进入删除态：立刻卸载聊天主体 / 横幅 / 工具栏声明（保留仅在设置抽屉内展示 ✓ 动画的 DetailPanel），
  // 等对话框关闭并切离当前路由后再由 KeepAliveStage 驱逐 kept-page。
  if (entityDeleted) {
    if (visible && isSettingsOpen && !isGroupChannel && agentId !== undefined) {
      return (
        <div
          className="contents"
          data-channel-id={channelId}
          data-channel-visible=""
        >
          <DetailPanel
            onClose={handleCloseDetail}
            open
            detail={<LazyAgentProfile agentId={agentId} />}
          >
            <div className="hidden" />
          </DetailPanel>
        </div>
      );
    }
    return null;
  }

  return (
    <FilePreviewHost
      active={visible && !entityDeleted}
      onOpen={handleFilePreviewOpened}
      scopeKey={channelId}
    >
      <div
        className="contents"
        data-channel-id={channelId}
        ref={channelStageRef}
        {...(visible ? { "data-channel-visible": "" } : {})}
      >
        {visible ? <h1 className="sr-only">{channelHeading}</h1> : null}
        {visible ? (
          <ChannelMarkRead channelId={channelId} visible={visible} />
        ) : null}
        <MessageFind channelId={channelId} visible={visible} />
        <DetailPanel
          detail={
            showFilePreviewPane ? (
              <LazyFilePreviewDrawer scopeKey={channelId} />
            ) : canShowBotSettings && agentId !== undefined ? (
              <LazyAgentProfile agentId={agentId} />
            ) : null
          }
          onClose={handleCloseActiveDetail}
          // 窄窗口里 DetailPanel 降级为画在 body 上的 Sheet：频道隐藏时一律收起，避免盖在别的页面上。
          open={visible && (showFilePreviewPane || showSettingsPane)}
          title={showFilePreviewPane ? t("channelPage.filePreview") : undefined}
        >
          {agentId && !isGroupChannel ? (
            <TopicTitle
              agentId={agentId}
              title={channelHeading}
              open={() => setHistoryOpen(true)}
            />
          ) : null}
          {visible && !isGroupChannel ? (
            <RegisterBotChat
              agentId={agentId}
              computerOpen={isWatching}
              computerAvailable={computerAvailable}
              onComputerChange={setWatching}
              onNewTopic={() =>
                agentId
                  ? void navigate({
                      to: "/channel/new",
                      search: { agent: agentId, topic: "new" },
                    })
                  : undefined
              }
              onSettingsChange={(open) => {
                if (open) {
                  setPreferFilesOverSettings(false);
                  closeAllPreviews();
                }
                void navigate({
                  search: (previous) => ({
                    ...previous,
                    settings: open ? true : undefined,
                  }),
                });
              }}
              settingsOpen={showSettingsPane}
              onHistory={() => setHistoryOpen(true)}
              onExportShare={() => setExportShareOpen(true)}
              exportShareDisabled={!hasChannelMessages}
            />
          ) : null}
          {!isGroupChannel && agentId ? (
            <LazyBotThreadHistoryDialog
              agentId={agentId}
              currentThreadId={channel.data?.threadId}
              onOpenChange={setHistoryOpen}
              onPick={(threadId) => void openThread(agentId, threadId)}
              open={historyOpen}
            />
          ) : null}
          {channel.data ? (
            <LazyExportShareDialog
              channelId={channelId}
              channelTitle={channel.data.name}
              isEmpty={!hasChannelMessages}
              onOpenChange={setExportShareOpen}
              open={exportShareOpen}
            />
          ) : null}
          {!isGroupChannel && agentId && channel.data?.agentIds.length === 1 ? (
            <BotPausedBanner agentId={agentId} />
          ) : null}
          <ChannelBody
            channel={channel.data}
            error={channel.error}
            isPending={channel.isPending || releasedAgent !== null}
            onBusyChange={setMainBusy}
            onOpenSideChat={handleOpenSideChat}
            onRetry={() => void channel.refetch()}
          />
        </DetailPanel>
        {delegatedMenu.targets ? (
          <FilePathContextMenu
            onOpenChange={(nextOpen) =>
              setDelegatedMenu((prev) => ({ ...prev, open: nextOpen }))
            }
            open={delegatedMenu.open}
            opener={delegatedMenu.opener}
            point={delegatedMenu.point}
            targets={delegatedMenu.targets}
          />
        ) : null}
        {sideEverOpened && !isGroupChannel && channel.data?.threadId ? (
          <ScopedErrorBoundary
            channelId={channelId}
            description={t("channelPage.sideChatError")}
            onDismiss={handleDismissSideError}
            region="overlay-side-chat"
            resetKey={`${channelId}:${channel.data.threadId}:${visible && isSideOpen ? "open" : "closed"}`}
            routePath="overlay:side-chat"
            scope="overlay"
            title={t("channelPage.sideChatUnavailable")}
            variant="overlay"
          >
            <LazySideChatDrawer
              isMainRunning={mainBusy}
              onInitialQuestionConsumed={clearPendingSideQuestion}
              onOpenChange={setSideOpen}
              open={visible && isSideOpen}
              parentThreadId={channel.data.threadId}
              pendingInitialQuestion={pendingSideQuestion}
            />
          </ScopedErrorBoundary>
        ) : null}
      </div>
    </FilePreviewHost>
  );
});

/**
 * 仅在当前频道可见时订阅 `channelListQueryOptions()`，并通过 `select` 投影为当前 `channelId` 的标量
 * `unseen: boolean`：避免发消息乐观更新或无关频道的 WebSocket 补丁唤醒整页 `ChannelPage` 及所有 KeepAlive 保活频道。
 */
const ChannelMarkRead = memo(function ChannelMarkRead({
  channelId,
  visible,
}: {
  channelId: string;
  visible: boolean;
}) {
  const queryClient = useQueryClient();
  const markRead = useMutation(markChannelReadMutationOptions(queryClient));
  const selectUnseen = useCallback(
    (data: InfiniteData<ChannelListPage>): boolean => {
      for (const page of data.pages) {
        for (const row of page.channels) {
          if (row.id === channelId) return hasUnseenActivity(row);
        }
      }
      return false;
    },
    [channelId],
  );
  const { data: unseen = false } = useInfiniteQuery({
    ...channelListQueryOptions(),
    select: selectUnseen,
  });
  const markReadMutate = markRead.mutate;
  useExternalConnection(
    unseen && visible ? channelId || "__channel__" : false,
    () => {
      // 藏着时机器人回复了不算「看过」：回来时再标。
      if (unseen && visible) {
        markReadMutate(channelId);
      }
    },
  );
  return null;
});

export function isChannelNotFoundError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const status = (error as { status?: unknown }).status;
  return status === 404 || status === 410;
}

/**
 * 渲染当前频道的主体内容：单机器人频道进入完整会话视图，多机器人频道进入原生群聊协作视图。
 */
// `memo`：`visible` 变了（从设置回来）`ChannelPage` 要重画，但聊天本身（props 是同一个对话对象和两个布尔）
// 不用跟着重画——要知道「看不看得见」的地方读 `KeptVisibleContext` / `useKeptVisibility`。
export const ChannelBody = memo(function ChannelBody({
  channel,
  isPending,
  error,
  onRetry,
  onOpenSideChat,
  onBusyChange,
}: {
  channel: AgentChannel | undefined;
  isPending: boolean;
  error?: unknown;
  onRetry?: () => void;
  onOpenSideChat?: (initialQuestion?: string) => void;
  onBusyChange?: (busy: boolean) => void;
}) {
  const t = useT();
  // Nothing while the channel loads: a placeholder inside a local round-trip is a flicker.
  if (isPending) return null;
  if (error && !isChannelNotFoundError(error)) {
    const detail =
      error instanceof Error && error.message.trim()
        ? error.message.trim().slice(0, 240)
        : undefined;
    return (
      <div className="mx-auto w-full max-w-[520px] p-6 pt-16">
        <ErrorCard
          action={
            <Button
              nativeButton={false}
              render={<Link to="/" />}
              size="sm"
              variant="outline"
            >
              {t("channelPage.backToChat")}
            </Button>
          }
          description={t("channelPage.loadErrorDesc")}
          detail={detail}
          onRetry={onRetry}
          title={t("channelPage.loadErrorTitle")}
        />
      </div>
    );
  }
  if (error || !channel) {
    return (
      // 旧链接 / 删掉的对话：一张错误卡和出路（DESIGN.md §71.3），不是左上角一行红字。
      <div className="mx-auto w-full max-w-[520px] p-6 pt-16">
        <ErrorCard
          action={
            <Button
              className="mt-2"
              nativeButton={false}
              render={<Link to="/" />}
              size="sm"
              variant="outline"
            >
              {t("channelPage.backToChat")}
            </Button>
          }
          description={t("channelPage.notFoundDesc")}
          title={t("channelPage.notFoundTitle")}
        />
      </div>
    );
  }

  if (channel.agentIds.length > 1) {
    return <LazyGroupChatView channel={channel} key={channel.id} />;
  }

  const runtimeAgentId =
    channel.agentIds.length === 1 ? channel.agentIds[0] : undefined;
  if (!runtimeAgentId) {
    return (
      <p className="p-8 text-sm text-muted-foreground" role="status">
        {t("channelPage.noBotMember")}
      </p>
    );
  }

  // Remount on channel changes so 会话客户端 agent/thread state cannot leak between channels.
  return (
    <ChannelChat
      channel={channel}
      key={channel.id}
      onBusyChange={onBusyChange}
      onOpenSideChat={onOpenSideChat}
      runtimeAgentId={runtimeAgentId}
    />
  );
});

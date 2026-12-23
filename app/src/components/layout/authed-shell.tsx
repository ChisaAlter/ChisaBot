import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Outlet,
  useNavigate,
  useRouter,
  useRouterState,
} from "@tanstack/react-router";
import {
  memo,
  useCallback,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { CHANNEL_ROUTE_ID } from "@/components/channels/chat-search";
import { ScopedErrorBoundary } from "@/components/crash-recovery-card";
import { GlassShell, scopeOfPath } from "@/components/layout/glass-shell";
import { KEPT_TTL_MS, KeepAliveStage } from "@/components/layout/keep-alive";
import { RailParked } from "@/components/layout/rail-sidebar";
import type { ShellScope } from "@/components/layout/roster-scope";
import { registerSidebarPreloader } from "@/components/layout/sidebar-preload";
import { WorkspaceSetupBanner } from "@/components/layout/workspace-setup-banner";
import { RouteSkeleton, SidebarSkeleton } from "@/components/startup-status";
import { lazyPart } from "@/components/ui/lazy-part";
import {
  useExternalConnection,
  useReplyNotifications,
} from "@/hooks";
import { isChannelDeleted } from "@/lib/agents/deleted-guard";
import { useLanding } from "@/lib/agents/landing";
import { currentUserQueryOptions, needsOnboarding } from "@/lib/auth/queries";
import { draftKeptTtl } from "@/lib/channels/draft-channel";
import { useChannelEvents } from "@/lib/channels/use-channel-events";
import { clearPendingBot } from "@/lib/chat/pending-switch";
import { desktopWindow } from "@/lib/desktop-window";
import { completeOnboardingMutationOptions } from "@/lib/onboarding/mutations";
import { preloadNavigationWhenIdle } from "@/lib/perf/preload-navigation";

/*
 * 整个聊天（会话客户端、Markdown、工具卡片……）只在地址是一段聊天、或 `/` 正要跳进聊天时才下载（DESIGN.md §41.5）；
 * 直接打开设置 / 管理 / 待处理时不进首屏。地址是聊天时 index.html 里的首屏预加载已经提前把它拉下来了。
 */
const ChannelPage = lazyPart(
  () => import("@/components/channels/channel-page").then((m) => m.ChannelPage),
  <RouteSkeleton />,
);

/*
 * 会话客户端连同工具卡片按需下载（DESIGN.md §41.5）。以前它包着整个 `_authed`，
 * 直接打开设置 / 管理也要先下载、执行它，首屏卡在「正在加载 ChisaBot…」。用得到它的上下文的只有聊天这一块的主区
 * （留着的聊天、新聊天、群聊……；管理里的组件预览自己包一层），所以它只包主区，而且第一次进聊天这一块才挂上：
 * - 挂上的那一刻正好是地址从设置 / 管理换进聊天、主区内容本来就要整个换掉的时候，看不出来；
 * - 挂上以后再也不摘（`conversationMounted` 只会从 false 变 true），留着的聊天去设置再回来照旧不卸载（§98），
 *   正在跑的回合、登记过的前端工具一直在，和以前全局一个 Provider 一样只有一个实例。
 */
const ChatConversation = lazyPart(
  () =>
    import("@/lib/conversations/provider").then(
      (m) => m.ConversationToolsProvider,
    ),
  <RouteSkeleton />,
);

/* 左栏、右栏只在自己那一块（聊天 / 设置 / 管理）用到时下载；没到之前画同样形状的骨架。 */
const LeftRail = lazyPart(
  () => import("@/components/layout/left-rail").then((m) => m.LeftRail),
  <SidebarSkeleton className="glass-sidebar-container" />,
);
const SettingsSidebar = lazyPart(
  () =>
    import("@/components/settings/settings-sidebar").then(
      (m) => m.SettingsSidebar,
    ),
  <SidebarSkeleton className="glass-sidebar-container" />,
);
const AdminSidebar = lazyPart(
  () => import("@/components/admin/admin-sidebar").then((m) => m.AdminSidebar),
  <SidebarSkeleton className="glass-sidebar-container" />,
);
const PanelRail = lazyPart(() =>
  import("@/components/panels/panel-rail").then((m) => m.PanelRail),
);

registerSidebarPreloader((to) => {
  if (to === "/settings" || to.startsWith("/settings/")) {
    void import("@/components/settings/settings-sidebar").catch(() => undefined);
    return;
  }
  if (to === "/admin" || to.startsWith("/admin/")) {
    void import("@/components/admin/admin-sidebar").catch(() => undefined);
  }
});

/**
 * 登录之后的那个外壳（DESIGN.md §98）。
 *
 * 以前聊天（`_app`）、设置、管理各自画一个 `GlassShell`：从设置回聊天 = 整个外壳卸载再装一遍，聊天跟着卸载，
 * 回来时重新接入、回放、读历史，发送键闪成「停止」、气泡重排、右栏重载——用户看到的「切回来总要刷新一次」。
 *
 * 现在外壳只有一个，挂在 `_authed`：换页面只换左栏内容（聊天 / 设置 / 管理）、顶栏的 scope 和右栏是否显示。
 * 聊天由 `KeptChat` 画在主区里，离开时不卸载，只是藏起来（不可见、不可点、尺寸冻住不重排），回来时原样出现。
 * 没有外壳的页面（引导、登录授权）照旧直接画。
 */
function isStandaloneShellPath(pathname: string): boolean {
  return pathname === "/onboarding" || pathname.startsWith("/sign-in");
}

/** 任务中心 / 工作流 / 待处理自带全屏主工作台，隐藏右侧 PanelRail 避免双份任务中心重影并释放宽度。 */
export function isWorkspaceHubPath(pathname: string): boolean {
  return (
    pathname === "/tasks" ||
    pathname.startsWith("/tasks/") ||
    pathname === "/workflows" ||
    pathname.startsWith("/workflows/") ||
    pathname === "/approvals" ||
    pathname.startsWith("/approvals/")
  );
}

export function AuthedShell() {
  const standalone = useRouterState({
    select: (s) => isStandaloneShellPath(s.location.pathname),
  });
  if (standalone) return <Outlet />;
  if (desktopWindow()?.settingsWindow) return <SettingsFrame />;
  return <ShellFrame />;
}

function SettingsFrame() {
  const scope = useRouterState({ select: (s) => scopeOfPath(s.location.pathname) });
  return (
    <GlassShell scope={scope} sidebar={<SettingsSidebar className="glass-sidebar-container" />}>
      <Outlet />
    </GlassShell>
  );
}

/*
 * 藏着的右栏在进出设置时不重画（jank P1-6；聊天的 memo 见下面 KeptChannelPage）：地址变了只是 `visible` 翻一下，
 * 其余 props 都没变，memo 让它们整棵跳过。
 */
const KeptPanelRail = memo(PanelRail);
const KEPT_PANEL_RAIL = <KeptPanelRail />;

// Double-rAF idle warmup prefetches sidebars and primary routes after first paint;
// AccountMenu/AccountDock/SectionRail pair intent preloading before click completes.

/**
 * Automatically mark first-run onboarding complete when a new user lands directly in the
 * workspace, so they are never gated by `/onboarding` while still allowing manual visits.
 */
function useAutoCompleteOnboarding() {
  const queryClient = useQueryClient();
  const { data: user } = useQuery(currentUserQueryOptions());
  const complete = useMutation(completeOnboardingMutationOptions(queryClient));
  const attemptedRef = useRef<string | null>(null);
  const mutateRef = useRef(complete.mutate);
  mutateRef.current = complete.mutate;

  const pendingUserId = user && needsOnboarding(user) ? user.id : false;
  useExternalConnection(pendingUserId, (userId) => {
    if (attemptedRef.current === userId) return;
    attemptedRef.current = userId;
    mutateRef.current();
  });
}

function ShellFrame() {
  useChannelEvents();
  useReplyNotifications();
  useAutoCompleteOnboarding();
  const router = useRouter();
  useEffect(() => {
    return preloadNavigationWhenIdle([
      () => SettingsSidebar.preload(),
      () => PanelRail.preload(),
      () => router.preloadRoute({ to: "/settings" }),
      () => router.preloadRoute({ to: "/tasks" }),
      () => router.preloadRoute({ to: "/approvals" }),
      () => router.preloadRoute({ to: "/bots" }),
    ]);
  }, [router]);
  // 外壳仅订阅粗粒度 scope 与 rightHidden，隔离 pathname 变化避免每次切会话/切设置子页都重渲整壳。
  const scope = useRouterState({
    select: (s) => scopeOfPath(s.location.pathname),
  });
  const rightHidden = useRouterState({
    select: (s) => {
      const p = s.location.pathname;
      return scopeOfPath(p) !== "app" || isWorkspaceHubPath(p);
    },
  });
  const conversationRoute = scope === "app" && !rightHidden;
  // 进过一次聊天就保持会话上下文挂载（见上面 ChatConversation）。
  const [conversationMounted, setConversationMounted] = useState(conversationRoute);
  if (conversationRoute && !conversationMounted) setConversationMounted(true);
  const conversationPreloadedRef = useRef(false);
  if (conversationMounted && !conversationPreloadedRef.current) {
    // Existing conversations also preload the history chunk from the HTML route map.
    conversationPreloadedRef.current = true;
    void ChatConversation.preload();
  }
  const sidebar = useMemo(() => <ShellSidebar scope={scope} />, [scope]);
  const stageContent = useMemo(
    () => (
      <>
        {conversationRoute && <WorkspaceSetupBanner scope={scope} />}
        {conversationMounted ? (
          <ChatConversation>
            <KeptChatStage />
          </ChatConversation>
        ) : (
          <KeptChatStage />
        )}
      </>
    ),
    [conversationMounted, conversationRoute, scope],
  );
  return (
    <GlassShell
      // 右栏面板卡只属于对话页；在设置 / 管理 / 任务中心 / 工作流 / 待处理里藏起来而不是卸载，切回不重载且同步停掉轮询。
      right={KEPT_PANEL_RAIL}
      rightHidden={rightHidden}
      scope={scope}
      sidebar={sidebar}
    >
      {stageContent}
    </GlassShell>
  );
}

/**
 * 左栏：聊天左栏（`LeftRail`）一直挂着，在设置 / 管理里只是藏起来（`parked`），旁边换上设置 / 管理的左栏（#403）。
 * 以前按 scope 三选一，关设置 = 聊天左栏重新挂上、重画整份名单、重新拉列表。两个孩子的位置固定，换 scope 不会让
 * 聊天左栏换位置重挂；`memo`：设置里切分类（只有 pathname 变）时整块不重画。
 */
export const ShellSidebar = memo(function ShellSidebar({
  scope,
}: {
  scope: ShellScope;
}) {
  // 首次访问设置 / 管理后保持侧栏常驻挂载（parked 时 hidden + inert，不占位、不计入 backdrop-filter），
  // 来回切换聊天与设置 / 管理不再重复卸载挂载。
  const [settingsMounted, setSettingsMounted] = useState(
    scope === "settings",
  );
  if (scope === "settings" && !settingsMounted) setSettingsMounted(true);
  const [adminMounted, setAdminMounted] = useState(scope === "admin");
  if (scope === "admin" && !adminMounted) setAdminMounted(true);
  const settingsParked = scope !== "settings";
  const adminParked = scope !== "admin";
  return (
    <>
      <ScopedErrorBoundary
        className="glass-sidebar-container"
        description="聊天侧边栏渲染出现异常，主工作区仍可正常使用。"
        region="sidebar-chat"
        resetKey={scope}
        routePath="sidebar:chat"
        scope="sidebar"
        title="侧边栏暂时无法显示"
        variant="sidebar"
      >
        <LeftRail className="glass-sidebar-container" parked={scope !== "app"} />
      </ScopedErrorBoundary>
      {settingsMounted ? (
        <div
          aria-hidden={settingsParked || undefined}
          className={settingsParked ? "hidden" : "contents"}
          data-settings-rail-parked={settingsParked ? "true" : undefined}
          inert={settingsParked}
        >
          <RailParked value={settingsParked}>
            <ScopedErrorBoundary
              className="glass-sidebar-container"
              description="设置导航渲染出现异常，右侧内容区仍可正常使用。"
              region="sidebar-settings"
              resetKey={scope}
              routePath="sidebar:settings"
              scope="sidebar"
              title="侧边栏暂时无法显示"
              variant="sidebar"
            >
              <SettingsSidebar
                className="glass-sidebar-container"
                parked={settingsParked}
              />
            </ScopedErrorBoundary>
          </RailParked>
        </div>
      ) : null}
      {adminMounted ? (
        <div
          aria-hidden={adminParked || undefined}
          className={adminParked ? "hidden" : "contents"}
          data-admin-rail-parked={adminParked ? "true" : undefined}
          inert={adminParked}
        >
          <RailParked value={adminParked}>
            <ScopedErrorBoundary
              className="glass-sidebar-container"
              description="管理导航渲染出现异常，右侧内容区仍可正常使用。"
              region="sidebar-admin"
              resetKey={scope}
              routePath="sidebar:admin"
              scope="sidebar"
              title="侧边栏暂时无法显示"
              variant="sidebar"
            >
              <AdminSidebar
                className="glass-sidebar-container"
                parked={adminParked}
              />
            </ScopedErrorBoundary>
          </RailParked>
        </div>
      ) : null}
    </>
  );
});

type ChatAddress = {
  channelId: string;
  settings?: boolean;
  watch?: boolean;
  side?: boolean;
};

/** 当前地址是不是一段聊天（`/channel/:id`），是的话它的参数。 */
function useChatAddress(): ChatAddress | null {
  const key = useRouterState({
    select: (s) => {
      const match = s.matches.find((m) => m.routeId === CHANNEL_ROUTE_ID);
      if (!match) return "";
      const search = match.search as {
        settings?: boolean;
        watch?: boolean;
        side?: boolean;
      };
      return JSON.stringify([
        (match.params as { channelId: string }).channelId,
        search.settings === true,
        search.watch === true ? true : search.watch === false ? false : null,
        search.side === true,
      ]);
    },
  });
  // 同一个地址给同一个对象：`useDeferredValue` 按引用比，每次新对象会白跑一遍延后渲染。
  return useMemo(() => {
    if (!key) return null;
    const [channelId, settings, watch, side] = JSON.parse(key) as [
      string,
      boolean,
      boolean | null,
      boolean,
    ];
    return {
      channelId,
      ...(settings ? { settings: true } : {}),
      ...(watch === null ? {} : { watch }),
      ...(side ? { side: true } : {}),
    };
  }, [key]);
}

const sameAddress = (a: ChatAddress, b: ChatAddress) =>
  a.channelId === b.channelId &&
  a.settings === b.settings &&
  a.watch === b.watch &&
  a.side === b.side;

/** 地址没换时（延后渲染还没跟上的那一次、左栏高亮那一次）不重画整段对话。 */
const KeptChannelPage = memo(ChannelPage);
const chatKey = (a: ChatAddress) => a.channelId;

type LandingHint = {
  loading: boolean;
  channelId: string | null;
};

/**
 * 仅在 `/` 路由挂载时订阅 `useLanding()`（`channelListQueryOptions` + `agentListQueryOptions` + `useMainBot`），
 * 避免聊天/设置路由下任意频道的 WebSocket 更新或乐观发消息触发整个 `ChatStage` 重渲。
 */
function LandingChannelProbe({
  onChange,
}: {
  onChange: (hint: LandingHint) => void;
}) {
  const landing = useLanding();
  const loading = landing.state === "loading";
  const channelId =
    landing.state === "ready" && landing.target.to === "/channel/$channelId"
      ? landing.target.params.channelId
      : null;
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  useLayoutEffect(() => {
    onChangeRef.current({ loading, channelId });
  }, [loading, channelId]);
  return null;
}

/** 主区：留着的聊天 + 当前路由（`KeepAliveStage`，DESIGN.md §98）。`/` 正在跳到聊天时，留着的聊天照样露着。 */
function ChatStage() {
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const navigate = useNavigate();
  const handleGoHome = useCallback(() => {
    void navigate({ to: "/" });
  }, [navigate]);
  const routeAddress = useChatAddress();
  /*
   * 切会话即时反馈（FIX-PLAN F0 / P1-1）：从一段对话换到另一段时，整段对话的重新挂载放进延后渲染
   * （`useDeferredValue`，可被打断、不算在点击那一帧里）。这一帧只画左栏高亮，旧对话半透明留着（`data-switching`），
   * 新对话画好了再一次换上，不留白。从设置等别的页面回到对话不延后（那时没有旧对话可留）。
   */
  const deferredAddress = useDeferredValue(routeAddress);
  const switching =
    routeAddress !== null &&
    deferredAddress !== null &&
    routeAddress.channelId !== deferredAddress.channelId;
  const address = switching ? deferredAddress : routeAddress;
  // 地址变了、新对话也换上了（它登记的机器人控件已经到位）才清掉左栏的「正在切过去」，
  // 不然延后渲染那一段旧对话的机器人会跟着又亮起来。
  useExternalConnection(switching ? false : `settled:${pathname}`, () => {
    clearPendingBot();
  });
  // `/` 正在跳的那段（最近的对话）正是留着的这段时才先露着；跳向别的机器人 / 空聊天时不露，免得闪一下别人的对话。
  const isLanding = pathname === "/";
  const [landingHint, setLandingHint] = useState<LandingHint | null>(null);
  if (!isLanding && landingHint !== null) setLandingHint(null);
  const handleLandingChange = useCallback((next: LandingHint) => {
    setLandingHint((previous) =>
      previous &&
      previous.loading === next.loading &&
      previous.channelId === next.channelId
        ? previous
        : next,
    );
  }, []);
  // 还没发过的草稿对话（A1）：只有去新话题页时藏起来就卸载（随即回收，`draft-channel.ts`）；去设置等别的页面照常留
  // 10 分钟，回来图和上传都在。
  const keptTtl = useCallback(
    (kept: ChatAddress) => draftKeptTtl(kept.channelId, pathname, KEPT_TTL_MS),
    [pathname],
  );
  return (
    <>
      {isLanding ? (
        <LandingChannelProbe onChange={handleLandingChange} />
      ) : null}
      <KeepAliveStage
        address={address}
        switching={switching}
        evicted={(kept) =>
          isChannelDeleted(kept.channelId) &&
          address?.channelId !== kept.channelId
        }
        idleVisible={(kept) =>
          !isChannelDeleted(kept.channelId) &&
          isLanding &&
          (landingHint === null ||
            landingHint.loading ||
            landingHint.channelId === kept.channelId)
        }
        ttlMs={keptTtl}
        renderKept={(kept, { visible, epoch }) => (
          <ScopedErrorBoundary
            channelId={kept.channelId}
            key={kept.channelId}
            loadingFallback={<RouteSkeleton />}
            onGoHome={handleGoHome}
            region="chat-stage"
            resetKey={`${kept.channelId}:${epoch}`}
            routePath={`/channel/${kept.channelId}`}
            scope="channel"
            variant="stage"
          >
            <KeptChannelPage
              channelId={kept.channelId}
              epoch={epoch}
              /*
               * 换一段对话就是换一页（2026-10-22）：`ChannelPage` 自己也有「这段对话的」状态——历史对话弹窗开着没有、
               * 计算机自动切标签上一个机器人是不是在干活。不按 channelId 分开的话，从左栏换机器人时那两样都跟着过去了
               * （弹窗突然开在新机器人上）。聊天本身由下面 `ChannelBody` 的 `key={channel.id}` 换，这里只是把壳也换掉。
               */
              key={kept.channelId}
              settings={kept.settings}
              side={kept.side}
              visible={visible}
              watch={kept.watch}
            />
          </ScopedErrorBoundary>
        )}
        // 一段对话一段（LRU，§98.6）：同一段里只是 ?settings / ?watch 变了不算换一段。
        keyOf={chatKey}
        same={sameAddress}
      >
        <ScopedErrorBoundary
          loadingFallback={<RouteSkeleton />}
          onGoHome={handleGoHome}
          region="route-outlet"
          resetKey={pathname}
          routePath={pathname}
          scope="route"
          variant="stage"
        >
          <Outlet />
        </ScopedErrorBoundary>
      </KeepAliveStage>
    </>
  );
}

const KeptChatStage = memo(ChatStage);

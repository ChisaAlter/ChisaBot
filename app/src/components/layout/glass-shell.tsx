import { useRouter } from "@tanstack/react-router";
import { memo, type ReactNode, useRef, useState } from "react";
import {
  GlassTopBar,
  StageWorkbenchOpenButton,
} from "@/components/layout/glass-topbar";
import { PhoneGestures } from "@/components/layout/phone-gestures";
import { RosterToggle } from "@/components/layout/roster-toggle";
import { ServerConnectionBanner } from "@/components/layout/server-connection-banner";
import { SidebarShell } from "@/components/layout/sidebar-shell";
import {
  MAIN_CONTENT_ID,
  SkipToMainLink,
} from "@/components/layout/skip-to-main-link";
import { StageActionsSlotContext } from "@/components/layout/stage-actions-slot";
import { WorkingCrewStrip } from "@/components/layout/working-crew-strip";
import { ActivityOutletProvider } from "@/components/panels/activity-outlet";
import { ShellBoundary } from "@/components/startup-status";
import { AfterIdle, lazyPart } from "@/components/ui/lazy-part";
import { useOptionalSidebar } from "@/components/ui/sidebar";
import { useExternalConnection, useWindowEvent } from "@/hooks";
import { desktopWindow } from "@/lib/desktop-window";
import { KeptVisibleContext } from "@/lib/kept-visible";
import { usePanelRailOpen, useWideForRail } from "@/lib/panels/rail-open";
import { usePresenceFlag } from "@/lib/presence-flag";
import { requestSettingsSearchFocus } from "@/lib/settings/search-focus";
import { requestSidebarSearchFocus } from "@/lib/sidebar-search";
import { cn } from "@/lib/utils";
import type { ShellScope } from "./roster-scope";

/* 安装提示不进首屏同步包；挂在主列布局流里（见下方 glass-main），由胶囊本身占掉高度。 */
const InstallHint = lazyPart(() =>
  import("@/components/install-hint").then((m) => m.InstallHint),
);

/** 桌面聊天的 Bot 列表、会话与动态栏共用一个窗口。其他页面和抽屉模式保留独立顶栏。 */
export const GlassShell = memo(function GlassShell({
  scope,
  sidebar,
  right,
  rightHidden = false,
  children,
}: {
  scope: ShellScope;
  sidebar: ReactNode;
  right?: ReactNode;
  /** 右栏留着但不显示（设置 / 管理 / 任务中心等），回到聊天时不重新挂载（DESIGN.md §98）。 */
  rightHidden?: boolean;
  children: ReactNode;
}) {
  // 鼠标设备上根元素 overflow:hidden（styles.css §41 ②）；以前是 `html:has(> body .glass-shell)`。
  usePresenceFlag("has-shell", "html");
  return (
    <SidebarShell
      className="glass-shell a-outer h-svh overflow-hidden"
      iconWidth="58px"
      preferences={scope !== "app"}
      width={scope === "app" ? "248px" : "224px"}
    >
      <ActivityOutletProvider>
        <MonolithFrame
          right={right}
          rightHidden={rightHidden}
          scope={scope}
          sidebar={sidebar}
        >
          {children}
        </MonolithFrame>
      </ActivityOutletProvider>
    </SidebarShell>
  );
});

const MonolithFrame = memo(function MonolithFrame({
  scope,
  sidebar,
  right,
  rightHidden,
  children,
}: {
  scope: ShellScope;
  sidebar: ReactNode;
  right?: ReactNode;
  rightHidden: boolean;
  children: ReactNode;
}) {
  const sidebarCtx = useOptionalSidebar();
  const wideForRail = useWideForRail();
  const railOpen = usePanelRailOpen();
  const mobile = Boolean(sidebarCtx?.isMobile);
  const sideCollapsed = Boolean(
    sidebarCtx && !mobile && sidebarCtx.state === "collapsed",
  );
  const railClosed = rightHidden || !right || !wideForRail || !railOpen;
  const conversation = scope === "app" && Boolean(right) && !rightHidden;
  const desktopWorkspace = scope === "app" && Boolean(right) && !mobile;
  const desktopBridge = desktopWindow();
  const desktopChrome = Boolean(
    desktopBridge?.platform && desktopBridge.platform !== "darwin",
  );
  const [stageActionsSlot, setStageActionsSlot] = useState<HTMLElement | null>(
    null,
  );
  return (
    <StageActionsSlotContext.Provider value={stageActionsSlot}>
      <div
        className={cn(
          "a-monolith flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden relative",
          sideCollapsed && "side-collapsed",
          railClosed && "rail-closed",
        )}
        data-collapse-style="offcanvas"
        data-preferences={scope !== "app" ? "true" : undefined}
        data-settings-window={desktopWindow()?.settingsWindow || undefined}
        data-has-workbench={desktopWorkspace ? "true" : undefined}
        data-mobile={mobile ? "true" : undefined}
        data-rail-closed={railClosed ? "true" : undefined}
        data-scope={scope}
        data-side-collapsed={sideCollapsed ? "true" : undefined}
        data-testid="workspace-monolith"
      >
        <SkipToMainLink />
        <GlassTopBar
          scope={scope}
          workbenchAvailable={desktopWorkspace || conversation}
        />
        {scope === "app" && (
          <WorkingCrewStrip mode={conversation ? "attention-only" : "full"} />
        )}
        <SearchHotkey scope={scope} />
        <DrawerCloser />
        <CloseDrawerOnScope scope={scope} />
        <PhoneGestures />
        <div
          className="glass-body a-body relative flex min-h-0 min-w-0 flex-1"
          data-scope={scope}
        >
          {sidebar}
          <main
            className="glass-main a-stage relative flex min-h-0 min-w-0 flex-1 flex-col outline-none"
            id={MAIN_CONTENT_ID}
            tabIndex={-1}
          >
            {/*
             * 「安装 ChisaBot 应用」必须是主列的第一个普通流元素：它自己占掉高度，
             * 对话 / 设置内容自然从它下面开始，不再靠 body 属性给别的节点补 padding。
             */}
            <AfterIdle>
              <InstallHint />
            </AfterIdle>
            <ServerConnectionBanner />
            {desktopWorkspace && sideCollapsed ? (
              <RosterToggle className="stage-roster-toggle" scope="app" />
            ) : null}
            <div className="stage-head-actions" ref={setStageActionsSlot} />
            <div className="glass-main-content flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
              <ShellBoundary>{children}</ShellBoundary>
            </div>
            {desktopWorkspace && conversation && !desktopChrome ? (
              <StageWorkbenchOpenButton />
            ) : null}
          </main>
          {right ? (
            <div
              className={rightHidden ? "hidden" : "contents"}
              data-right-hidden={rightHidden ? "true" : undefined}
            >
              {/* 藏着的右栏不轮询、不放画面（DESIGN.md §98.3）。 */}
              <KeptVisibleContext value={!rightHidden}>
                {right}
              </KeptVisibleContext>
            </div>
          ) : null}
        </div>
      </div>
    </StageActionsSlotContext.Provider>
  );
});

/** 手机上新建机器人后抽屉自己收起，直接看到它的空聊天（成熟度扫查 F6；新建框挂在 _authed，够不着抽屉）。 */
const CLOSE_DRAWER_EVENT = "chisabot-close-drawer";
function DrawerCloser() {
  const sidebar = useOptionalSidebar();
  useWindowEvent(CLOSE_DRAWER_EVENT, () => {
    if (sidebar?.isMobile) sidebar.setOpenMobile(false);
  });
  return null;
}

/** 地址属于外壳的哪一块（聊天 / 设置 / 管理）。 */
export function scopeOfPath(pathname: string): ShellScope {
  if (pathname === "/settings" || pathname.startsWith("/settings/"))
    return "settings";
  if (pathname === "/admin" || pathname.startsWith("/admin/")) return "admin";
  return "app";
}

/**
 * 外壳只有一个（DESIGN.md §98）：手机上抽屉的开关状态不再随外壳卸载而清掉。换区域（聊天 ↔ 设置 ↔ 管理）时
 * 收起抽屉，而且要在**导航开始前**收：新区域的左栏是另一个组件，它的抽屉如果以「开着」挂上、紧接着在 effect
 * 里关掉，退出动画永远不会开始，透明的抽屉就一直盖在页面上、点不动（2026-10-17 预览 390 实测）。
 */
function CloseDrawerOnScope({ scope }: { scope: ShellScope }) {
  const sidebar = useOptionalSidebar();
  const router = useRouter();
  const latest = useRef({ scope, sidebar });
  latest.current = { scope, sidebar };
  useExternalConnection(true, () =>
    router.subscribe("onBeforeNavigate", ({ toLocation }) => {
      const { scope: current, sidebar: bar } = latest.current;
      if (scopeOfPath(toLocation.pathname) === current) return;
      if (bar?.isMobile && bar.openMobile) bar.setOpenMobile(false);
    }),
  );
  return null;
}

/**
 * Ctrl K / ⌘K：按当前区域统一分发到当前左栏顶部搜索框（聊天 → 搜索会话，设置/管理 → 搜索设置）；
 * 若左栏收起或窄屏抽屉未开，先展开再聚焦，消除设置页 capture 劫持冲突。
 */
function SearchHotkey({ scope }: { scope: ShellScope }) {
  const sidebar = useOptionalSidebar();
  useWindowEvent("keydown", (event) => {
    if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey)
      return;
    if (event.key.toLowerCase() !== "k") return;
    event.preventDefault();
    if (sidebar?.isMobile) sidebar.setOpenMobile(true);
    else if (sidebar && !sidebar.open) sidebar.setOpen(true);
    if (scope === "app") {
      requestSidebarSearchFocus();
    } else {
      requestSettingsSearchFocus();
    }
  });
  return null;
}

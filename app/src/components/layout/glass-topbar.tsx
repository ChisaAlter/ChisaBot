import {
  IconLayoutSidebarRight,
  IconMenu2,
  IconSearch,
} from "@tabler/icons-react";
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { memo } from "react";
import { BrandMark } from "@/components/layout/brand-mark";
import { RosterToggle } from "@/components/layout/roster-toggle";
import { TopBarRuntimeModeBadge } from "@/components/layout/runtime-mode-indicator";
import { useOptionalSidebar } from "@/components/ui/sidebar";
import { displayNameOf } from "@/lib/auth/keys";
import { currentUserQueryOptions } from "@/lib/auth/queries";
import {
  canCompact,
  desktopWindow,
  triggerMaximizeToggle,
  useDesktopWindow,
} from "@/lib/desktop-window";
import { useT } from "@/lib/i18n";
import {
  openPanelSheet,
  PANEL_RAIL_HOTKEY_LABEL,
  setPanelSheetOpen,
  togglePanelRail,
  usePanelRailOpen,
  usePanelSheetOpen,
  useWideForRail,
} from "@/lib/panels/rail-open";
import { usePendingActionCount } from "@/lib/pending-actions";
import { usePresenceFlag } from "@/lib/presence-flag";
import { PROTO_PREVIEW } from "@/lib/proto-preview";
import { requestSidebarSearchFocus } from "@/lib/sidebar-search";
import { cn } from "@/lib/utils";
import type { ShellScope } from "./roster-scope";
import { ToggleTip } from "./toggle-tip";
import { WindowControls } from "./window-controls";

export { WindowControls };

export function initialsOf(
  name: string | null | undefined,
  email: string | undefined,
) {
  const trimmed = name?.trim();
  if (trimmed) {
    // A CJK name reads best as its first character; a Latin one as its initials.
    if (/^[\u3400-\u9fff]/.test(trimmed)) return trimmed.slice(0, 1);
    return trimmed
      .split(/\s+/)
      .slice(0, 2)
      .map((part) => part[0]?.toUpperCase())
      .join("");
  }
  return email?.slice(0, 2).toUpperCase() ?? "?";
}

export function GlassAvatar({
  size = 44,
  ring = true,
}: {
  size?: number;
  ring?: boolean;
}) {
  const { data: user } = useQuery(currentUserQueryOptions());
  return (
    <span
      aria-hidden="true"
      className={cn("glass-avatar", ring && "glass-avatar-ring")}
      style={{ width: size, height: size, fontSize: size * 0.36 }}
    >
      {user?.image ? (
        <img
          alt=""
          className="glass-avatar-img"
          decoding="async"
          draggable={false}
          src={user.image}
        />
      ) : (
        initialsOf(displayNameOf(user), user?.email)
      )}
    </span>
  );
}

/**
 * 顶栏：桌面端在有左栏时把品牌字标交给左栏顶头 / 收起浮岛，顶栏仅保留居中忙碌条与 PC 窗口按钮；
 * 无左栏页面保留左上角品牌字标兜底。
 * 手机顶栏：左 ☰ 打开抽屉（有待处理审批 / 问题 / 确认时带红点）｜ 右 搜索按钮（打开抽屉并聚焦抽屉顶部的搜索框）。
 */
/**
 * 顶栏右上角 PC 窗口按钮订阅层：把 `useDesktopWindow()` 下沉到这层，
 * 切换小窗/最大化只重渲这 4 个按钮，避免整条 GlassTopBar（品牌字、WorkingCrewStrip 等）陪跑重渲。
 */
const TopBarWindowControls = memo(function TopBarWindowControls() {
  const desktop = useDesktopWindow();
  if (!desktop) return null;
  return (
    <WindowControls
      bridge={desktop.bridge}
      compact={desktop.compact}
      maximized={desktop.maximized}
    />
  );
});

/**
 * 顶栏右侧「工作台开关」按钮（◨）：订阅右栏开合与待处理角标，独立 memo 隔离重渲。
 * 宽屏切换常驻右栏，窄屏切换右侧抽屉。收起且有待审批项时右上显示琥珀点。
 */
const TopBarWorkbenchToggle = memo(function TopBarWorkbenchToggle() {
  const t = useT();
  const wide = useWideForRail();
  const railOpen = usePanelRailOpen();
  const sheetOpen = usePanelSheetOpen();
  const pending = usePendingActionCount();
  const active = wide ? railOpen : sheetOpen;
  const label = active ? t("topbar.closeWorkbench") : t("topbar.openWorkbench");
  const handleToggle = () => {
    if (wide) {
      togglePanelRail();
    } else if (sheetOpen) {
      setPanelSheetOpen(false);
    } else {
      openPanelSheet("user");
    }
  };
  return (
    <ToggleTip
      keys={wide ? PANEL_RAIL_HOTKEY_LABEL : undefined}
      label={label}
      side="bottom"
    >
      <button
        aria-controls={wide ? "chisabot-panel-rail" : "chisabot-panel-sheet"}
        aria-expanded={active}
        aria-label={label}
        className={cn("ico-btn topbar-rail-toggle", active && "is-active")}
        data-testid="topbar-rail-toggle"
        onClick={handleToggle}
        type="button"
      >
        <IconLayoutSidebarRight aria-hidden className="size-4" stroke={1.8} />
        {!active && pending > 0 ? (
          <span
            aria-hidden
            className="topbar-rail-dot"
            data-testid="topbar-rail-pending-dot"
          />
        ) : null}
      </button>
    </ToggleTip>
  );
});

/** 桌面聊天右栏或抽屉收起时，标题区提供展开入口。 */
export const StageWorkbenchOpenButton = memo(
  function StageWorkbenchOpenButton() {
    const t = useT();
    const wide = useWideForRail();
    const railOpen = usePanelRailOpen();
    const sheetOpen = usePanelSheetOpen();
    const pending = usePendingActionCount();
    const active = wide ? railOpen : sheetOpen;
    if (active) return null;
    const handleOpen = () => {
      if (wide) {
        togglePanelRail();
      } else {
        openPanelSheet("user");
      }
    };
    return (
      <ToggleTip
        keys={wide ? PANEL_RAIL_HOTKEY_LABEL : undefined}
        label={t("topbar.expandWorkbench")}
        side="bottom"
      >
        <button
          aria-controls={wide ? "chisabot-panel-rail" : "chisabot-panel-sheet"}
          aria-expanded={false}
          aria-label={t("topbar.expandWorkbench")}
          className="rail-head-icon stage-rail-toggle"
          data-testid="stage-rail-toggle"
          onClick={handleOpen}
          type="button"
        >
          <IconLayoutSidebarRight aria-hidden className="size-4" stroke={1.8} />
          {pending > 0 ? (
            <span aria-hidden className="topbar-rail-dot" />
          ) : null}
        </button>
      </ToggleTip>
    );
  },
);

export const GlassTopBar = memo(function GlassTopBar({
  scope = "app",
  workbenchAvailable = scope === "app",
}: {
  scope?: ShellScope;
  workbenchAvailable?: boolean;
}) {
  const t = useT();
  const sidebar = useOptionalSidebar();
  const mobile = Boolean(sidebar?.isMobile);
  const collapsed = Boolean(
    sidebar && !mobile && sidebar.state === "collapsed",
  );
  const bridge = desktopWindow();
  const drawerLabel =
    scope === "app"
      ? t("sidebar.botList")
      : scope === "settings"
        ? t("sidebar.settingsSections")
        : t("sidebar.adminNav");
  const isMacDesktop = bridge?.platform === "darwin";
  // macOS 的三栏标题区接管窗框，根页面的备用拖拽条也要让出按钮点击区。
  usePresenceFlag("has-topbar", "body");
  if (
    scope !== "app" &&
    !mobile &&
    (!bridge || bridge.settingsWindow || isMacDesktop)
  ) {
    return (
      <>
        <header className="preferences-toolbar">
          <div className="a-top-brand-slot">
            <RosterToggle scope={scope} />
          </div>
        </header>
        {bridge?.settingsWindow && !isMacDesktop ? (
          <header className="glass-topbar a-topbar settings-window-controls">
            <TopBarWindowControls />
          </header>
        ) : null}
      </>
    );
  }
  if (scope === "app" && workbenchAvailable && !mobile) {
    // 聊天页由三栏各自的标题区提供拖拽。无原生窗控的平台为按钮留一行。
    return bridge && !isMacDesktop ? (
      <header className="glass-topbar a-topbar chat-window-controls">
        <div className="a-top-stage-left" />
        <StageWorkbenchOpenButton />
        <div className="glass-topbar-end a-top-right">
          <TopBarRuntimeModeBadge />
          <TopBarWindowControls />
        </div>
      </header>
    ) : null;
  }
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: 容器只代理指针 / 右键 / 双击事件，键盘入口在内部的链接和按钮上
    <header
      className={cn("glass-topbar a-topbar", mobile && "is-portrait-overlay")}
      data-scope={scope}
      // 左栏收起 / PC 标题按钮个数直接写在顶栏上，CSS 不用挂在整个外壳上的 :has()（流式输出时会触发整页样式重算）。
      data-sidebar={sidebar && !mobile ? sidebar.state : undefined}
      data-winctrls={
        bridge
          ? isMacDesktop
            ? canCompact(bridge)
              ? 1
              : 0
            : canCompact(bridge)
              ? 4
              : 3
          : undefined
      }
      // PC 无边框窗口：空白处双击 = 最大化 / 还原（拖动由 -webkit-app-region 交给系统）。
      onDoubleClick={
        bridge
          ? (event) => {
              if ((event.target as HTMLElement).closest("a,button,input,label"))
                return;
              triggerMaximizeToggle(bridge);
            }
          : undefined
      }
    >
      {mobile ? (
        <div className="a-top-mobile-bar">
          <div className="glass-topbar-start">
            <button
              aria-label={t("topbar.openDrawer", { what: drawerLabel })}
              className="ico-btn portrait-menu-btn"
              data-testid="mobile-drawer-toggle"
              onClick={() => sidebar?.setOpenMobile(true)}
              type="button"
            >
              <IconMenu2
                aria-hidden
                className="portrait-menu-ico"
                stroke={1.8}
              />
              <MobileDrawerPendingDot />
            </button>
            {bridge && !isMacDesktop && workbenchAvailable ? (
              <TopBarWorkbenchToggle />
            ) : null}
            {!isMacDesktop ? <TopBarRuntimeModeBadge compact /> : null}
          </div>
          <div className="glass-topbar-end">
            {bridge ? (
              <>
                {isMacDesktop ? <TopBarRuntimeModeBadge compact /> : null}
                {isMacDesktop && workbenchAvailable ? (
                  <TopBarWorkbenchToggle />
                ) : null}
                <TopBarWindowControls />
              </>
            ) : (
              <>
                {isMacDesktop ? <TopBarRuntimeModeBadge compact /> : null}
                <MobileSearchButton scope={scope} />
                {workbenchAvailable ? <TopBarWorkbenchToggle /> : null}
              </>
            )}
          </div>
        </div>
      ) : (
        <>
          <div className="a-top-brand-slot glass-topbar-start">
            {scope === "app" && collapsed ? (
              <RosterToggle className="ico-btn" scope="app" />
            ) : (
              <span className="glass-brand">
                <BrandMark />
                {PROTO_PREVIEW && !collapsed ? (
                  <span
                    className="proto-badge"
                    title={t("topbar.protoBadgeTitle")}
                  >
                    {t("topbar.protoBadge")}
                  </span>
                ) : null}
              </span>
            )}
            {sidebar && !collapsed ? (
              <RosterToggle
                className="a-top-collapse-btn ico-btn"
                scope={scope}
              />
            ) : null}
          </div>
          <div className="a-top-stage-bar">
            <div className="a-top-stage-left" />
            <div className="a-top-right glass-topbar-end">
              <TopBarRuntimeModeBadge />
              {bridge ? <TopBarWindowControls /> : null}
            </div>
          </div>
        </>
      )}
    </header>
  );
});

/** 手机顶栏左上角 `☰` 抽屉按钮上的待处理红点：仅在手机模式挂载，避免桌面端多出一份轮询订阅。 */
function MobileDrawerPendingDot() {
  const pending = usePendingActionCount();
  return pending > 0 ? (
    <span aria-hidden className="portrait-pending-dot" />
  ) : null;
}

/** 竖屏（无桌面窗控）右边的搜索按钮：打开左栏抽屉，聚焦抽屉顶部的搜索框（设置 / 管理里先回聊天）。 */
function MobileSearchButton({ scope }: { scope: ShellScope }) {
  const t = useT();
  const sidebar = useOptionalSidebar();
  const navigate = useNavigate();
  return (
    <button
      aria-label={t("sidebar.searchChats")}
      className="ico-btn portrait-search-btn"
      data-testid="mobile-search-toggle"
      onClick={() => {
        if (scope !== "app") {
          requestSidebarSearchFocus();
          void navigate({ to: "/" });
          return;
        }
        sidebar?.setOpenMobile(true);
        requestSidebarSearchFocus();
      }}
      type="button"
    >
      <IconSearch aria-hidden className="size-4" stroke={1.8} />
    </button>
  );
}

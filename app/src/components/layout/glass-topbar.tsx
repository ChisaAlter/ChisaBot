import {
  IconDots,
  IconLayoutSidebarRightExpand,
  IconMenu2,
  IconSearch,
} from "@tabler/icons-react";
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import {
  cloneElement,
  type FocusEvent,
  memo,
  type MouseEvent,
  type PointerEvent,
  type ReactElement,
  startTransition,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { BrandMark } from "@/components/layout/brand-mark";
import { RosterToggle } from "@/components/layout/roster-toggle";
import { useOptionalSidebar } from "@/components/ui/sidebar";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { useDocumentEvent, useExternalConnection } from "@/hooks";
import { currentUserQueryOptions } from "@/lib/auth/queries";
import {
  canCompact,
  desktopWindow,
  triggerCompactToggle,
  triggerMaximizeToggle,
  useDesktopWindow,
} from "@/lib/desktop-window";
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
import { presenceRef } from "@/lib/presence-flag";
import { PROTO_PREVIEW } from "@/lib/proto-preview";
import { requestSidebarSearchFocus } from "@/lib/sidebar-search";
import { cn } from "@/lib/utils";
import { COMPACT_KEYS, WindowControls } from "./window-controls";

export { WindowControls };

export const PORTRAIT_MORE_MENU_ID = "chisabot-portrait-more-menu";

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
        initialsOf(user?.name, user?.email)
      )}
    </span>
  );
}

export type ShellScope = "app" | "settings" | "admin";

/**
 * 顶栏：桌面端在有左栏时把品牌字标交给左栏顶头 / 收起浮岛，顶栏仅保留居中忙碌条与 PC 窗口按钮；
 * 无左栏页面保留左上角品牌字标兜底。
 * 手机顶栏：左 ☰ 打开抽屉（有待处理审批 / 问题 / 确认时带红点）｜ 右 搜索按钮（打开抽屉并聚焦抽屉顶部的搜索框）。
 */
/**
 * 顶栏右上角 PC 窗口按钮订阅层：把 `useDesktopWindow()` 下沉到这层，
 * 切换小窗/最大化只重渲这 4 个按钮，避免整条 GlassTopBar（品牌字、WorkingCrewStrip 等）陪跑重渲。
 */
const TopBarWindowControls = memo(function TopBarWindowControls({
  portraitMinimal = false,
}: {
  portraitMinimal?: boolean;
}) {
  const desktop = useDesktopWindow();
  if (!desktop) return null;
  return (
    <WindowControls
      bridge={desktop.bridge}
      compact={desktop.compact}
      maximized={desktop.maximized}
      portraitMinimal={portraitMinimal}
    />
  );
});

/**
 * 竖屏方案 B 右侧 `⋯` 玻璃收纳菜单（PC 桌面端 Windows / Linux / macOS）：
 * 收纳「搜索伙伴与会话」「打开/关闭实时工作台」「切回宽屏窗口」「最大化 / 还原（非 macOS）」，
 * 待审批且工作台未开时在按钮右上角亮琥珀提醒点；支持点击外部、选完自动关闭与 Esc 关闭并还焦点。
 */
const PortraitMoreMenu = memo(function PortraitMoreMenu({
  scope,
}: {
  scope: ShellScope;
}) {
  const desktop = useDesktopWindow();
  const sidebar = useOptionalSidebar();
  const navigate = useNavigate();
  const wide = useWideForRail();
  const railOpen = usePanelRailOpen();
  const sheetOpen = usePanelSheetOpen();
  const pending = usePendingActionCount();
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);

  useDocumentEvent(
    "pointerdown",
    open
      ? (event) => {
          const target = event.target as Node | null;
          if (target && wrapRef.current?.contains(target)) return;
          setOpen(false);
        }
      : null,
  );

  useDocumentEvent(
    "keydown",
    open
      ? (event) => {
          if (event.key !== "Escape") return;
          event.stopPropagation();
          setOpen(false);
          triggerRef.current?.focus({ preventScroll: true });
        }
      : null,
  );

  if (!desktop) return null;
  const { bridge, compact, maximized } = desktop;
  const isMac = bridge.platform === "darwin";
  const workbenchActive = wide ? railOpen : sheetOpen;
  const showCompactAction = canCompact(bridge);
  const showMaximizeAction = !isMac;
  const hasWindowActions = showCompactAction || showMaximizeAction;
  const showPendingDot = scope === "app" && !workbenchActive && pending > 0;
  const searchKbd = isMac ? "⌘K" : "Ctrl+K";
  const compactKbd = isMac ? "⌘⇧M" : "Ctrl+⇧+M";

  const handleSearch = () => {
    setOpen(false);
    if (scope !== "app") {
      requestSidebarSearchFocus();
      void navigate({ to: "/" });
      return;
    }
    sidebar?.setOpenMobile(true);
    requestSidebarSearchFocus();
  };

  const handleToggleWorkbench = () => {
    setOpen(false);
    if (wide) {
      togglePanelRail();
    } else if (sheetOpen) {
      setPanelSheetOpen(false);
    } else {
      openPanelSheet("user");
    }
  };

  const handleToggleCompact = () => {
    setOpen(false);
    triggerCompactToggle(bridge);
  };

  const handleToggleMaximize = () => {
    setOpen(false);
    triggerMaximizeToggle(bridge);
  };

  return (
    <div className="portrait-more-wrap" data-portrait-more="" ref={wrapRef}>
      <button
        aria-controls={PORTRAIT_MORE_MENU_ID}
        aria-expanded={open}
        aria-haspopup="menu"
        aria-label={"更多窗口与工作台操作"}
        className={cn("ico-btn portrait-more-btn", open && "is-active")}
        data-testid="portrait-more-toggle"
        onClick={(event) => {
          event.stopPropagation();
          setOpen((prev) => !prev);
        }}
        ref={triggerRef}
        title={"搜索 / 工作台 / 切回宽屏"}
        type="button"
      >
        <IconDots aria-hidden className="size-4" stroke={2} />
        {showPendingDot ? (
          <span
            aria-hidden
            className="topbar-rail-dot"
            data-testid="portrait-more-pending-dot"
          />
        ) : null}
      </button>

      {open ? (
        <div
          aria-label={"窗口与工作台快捷菜单"}
          className="portrait-more-popover lg-surface"
          data-surface="elevated"
          data-testid="portrait-more-menu"
          id={PORTRAIT_MORE_MENU_ID}
          role="menu"
        >
          <button
            className="portrait-more-item"
            data-testid="portrait-more-search"
            onClick={handleSearch}
            role="menuitem"
            type="button"
          >
            <span className="portrait-more-item-left">
              <IconSearch aria-hidden className="size-3.5 shrink-0" stroke={1.85} />
              <span>{"搜索伙伴与会话"}</span>
            </span>
            <span className="portrait-more-kbd">{searchKbd}</span>
          </button>

          {scope === "app" ? (
            <button
              className="portrait-more-item"
              data-testid="portrait-more-workbench"
              onClick={handleToggleWorkbench}
              role="menuitem"
              type="button"
            >
              <span className="portrait-more-item-left">
                <svg
                  aria-hidden
                  className="shrink-0"
                  fill="none"
                  height="14"
                  stroke="currentColor"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth="1.35"
                  viewBox="0 0 14 14"
                  width="14"
                >
                  <rect height="9.5" rx="1.8" width="10.5" x="1.75" y="2.25" />
                  <path d="M8.75 2.5v9" />
                </svg>
                <span>{workbenchActive ? "关闭工作台" : "打开实时工作台"}</span>
              </span>
              {showPendingDot ? (
                <span
                  className="dyn-badge portrait-more-badge"
                  data-testid="portrait-more-pending-badge"
                >
                  {pending}
                </span>
              ) : null}
            </button>
          ) : null}

          {hasWindowActions ? (
            <hr aria-hidden className="portrait-more-sep" />
          ) : null}

          {showCompactAction ? (
            <button
              className="portrait-more-item"
              data-testid="portrait-more-compact"
              onClick={handleToggleCompact}
              role="menuitem"
              title={`${compact ? "切回宽屏窗口" : "小窗模式"}（${COMPACT_KEYS}）`}
              type="button"
            >
              <span className="portrait-more-item-left">
                {compact ? (
                  <svg
                    aria-hidden
                    className="shrink-0"
                    fill="none"
                    height="14"
                    stroke="currentColor"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth="1.35"
                    viewBox="0 0 14 14"
                    width="14"
                  >
                    <rect height="8" rx="1.6" width="11" x="1.5" y="2" />
                    <path d="M4.5 12h5" />
                  </svg>
                ) : (
                  <svg
                    aria-hidden
                    className="shrink-0"
                    fill="none"
                    height="14"
                    stroke="currentColor"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth="1.35"
                    viewBox="0 0 14 14"
                    width="14"
                  >
                    <rect height="10.5" rx="1.6" width="7" x="3.5" y="1.75" />
                    <path d="M6 10h2" />
                  </svg>
                )}
                <span>{compact ? "切回宽屏窗口" : "小窗模式"}</span>
              </span>
              <span className="portrait-more-kbd">{compactKbd}</span>
            </button>
          ) : null}

          {showMaximizeAction ? (
            <button
              className="portrait-more-item"
              data-testid="portrait-more-maximize"
              onClick={handleToggleMaximize}
              role="menuitem"
              type="button"
            >
              <span className="portrait-more-item-left">
                {maximized ? (
                  <svg
                    aria-hidden
                    className="shrink-0"
                    fill="none"
                    height="14"
                    stroke="currentColor"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth="1.35"
                    viewBox="0 0 14 14"
                    width="14"
                  >
                    <rect height="7.8" rx="1.4" width="7.8" x="2" y="4.2" />
                    <path d="M4.6 2h5.6c1 0 1.8.8 1.8 1.8v5.6" />
                  </svg>
                ) : (
                  <svg
                    aria-hidden
                    className="shrink-0"
                    fill="none"
                    height="14"
                    stroke="currentColor"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth="1.35"
                    viewBox="0 0 14 14"
                    width="14"
                  >
                    <rect height="9.5" rx="1.8" width="9.5" x="2.25" y="2.25" />
                  </svg>
                )}
                <span>{maximized ? "还原窗口" : "最大化 / 还原"}</span>
              </span>
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
});

/**
 * 顶栏右侧「工作台开关」按钮（◨）：订阅右栏开合与待处理角标，独立 memo 隔离重渲。
 * 宽屏（≥1280px）切换常驻右栏，窄屏切换右侧抽屉；收起且有待审批项时右上显示琥珀点。
 */
const TopBarWorkbenchToggle = memo(function TopBarWorkbenchToggle() {
  const wide = useWideForRail();
  const railOpen = usePanelRailOpen();
  const sheetOpen = usePanelSheetOpen();
  const pending = usePendingActionCount();
  const active = wide ? railOpen : sheetOpen;
  const label = active ? "关闭工作台" : "打开工作台";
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
        <svg
          aria-hidden
          fill="none"
          height="14"
          stroke="currentColor"
          strokeLinecap="round"
          strokeLinejoin="round"
          strokeWidth="1.35"
          viewBox="0 0 14 14"
          width="14"
        >
          <rect height="9.5" rx="1.8" width="10.5" x="1.75" y="2.25" />
          <path d="M8.75 2.5v9" />
        </svg>
        {!active && pending > 0 ? (
          <span aria-hidden className="topbar-rail-dot" />
        ) : null}
      </button>
    </ToggleTip>
  );
});

/**
 * 桌面端白色聊天舞台 `.a-stage` 右上角「展开工作台」按钮：
 * 仅在右栏/抽屉处于收起状态（`!active`）时渲染，图标 `IconLayoutSidebarRightExpand` (16px)；
 * 展开时返回 `null`（彻底隐藏），由右栏右上角 `IconLayoutSidebarRightCollapse` 在同一像素坐标承接收起（ΔX=0, ΔY=0）。
 */
export const StageWorkbenchOpenButton = memo(function StageWorkbenchOpenButton() {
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
      label="展开工作台"
      side="bottom"
    >
      <button
        aria-controls={wide ? "chisabot-panel-rail" : "chisabot-panel-sheet"}
        aria-expanded={false}
        aria-label="展开工作台"
        className="stage-rail-toggle"
        data-testid="stage-rail-toggle"
        onClick={handleOpen}
        type="button"
      >
        <IconLayoutSidebarRightExpand aria-hidden className="size-4" />
        {pending > 0 ? <span aria-hidden className="topbar-rail-dot" /> : null}
      </button>
    </ToggleTip>
  );
});

export function GlassTopBar({ scope = "app" }: { scope?: ShellScope }) {
  const sidebar = useOptionalSidebar();
  const mobile = Boolean(sidebar?.isMobile);
  const collapsed = Boolean(sidebar && !mobile && sidebar.state === "collapsed");
  const bridge = desktopWindow();
  const drawerLabel =
    scope === "app"
      ? "机器人列表"
      : scope === "settings"
        ? "设置分区"
        : "管理导航";
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: 容器只代理指针 / 右键 / 双击事件，键盘入口在内部的链接和按钮上
    <header
      className={cn("glass-topbar a-topbar", mobile && "is-portrait-overlay")}
      ref={presenceRef("has-topbar")}
      data-scope={scope}
      // 左栏收起 / PC 标题按钮个数直接写在顶栏上，CSS 不用挂在整个外壳上的 :has()（流式输出时会触发整页样式重算）。
      data-sidebar={sidebar && !mobile ? sidebar.state : undefined}
      data-winctrls={
        bridge
          ? mobile
            ? // 竖屏方案 B：macOS 原生红绿灯在左上角（0）；Windows/Linux 右侧仅留「最小化 + 关闭」（2），其余收入 ⋯ 菜单。
              bridge.platform === "darwin"
              ? 0
              : 2
            : // 宽屏：macOS 只剩「小窗模式」一个按钮，Windows/Linux 保留 4/3 键。
              bridge.platform === "darwin"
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
              if (
                (event.target as HTMLElement).closest(
                  "a,button,input,label,[role=menu],[role=menuitem],[data-portrait-more]",
                )
              )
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
              aria-label={`打开${drawerLabel}`}
              className="ico-btn portrait-menu-btn"
              data-testid="mobile-drawer-toggle"
              onClick={() => sidebar?.setOpenMobile(true)}
              type="button"
            >
              <IconMenu2 aria-hidden className="portrait-menu-ico" stroke={1.8} />
              <MobileDrawerPendingDot />
            </button>
          </div>
          <div className="glass-topbar-end">
            {bridge ? (
              <>
                <PortraitMoreMenu scope={scope} />
                <TopBarWindowControls portraitMinimal />
              </>
            ) : (
              <>
                <MobileSearchButton scope={scope} />
                {scope === "app" ? <TopBarWorkbenchToggle /> : null}
              </>
            )}
          </div>
        </div>
      ) : (
        <>
          <div className="a-top-brand-slot glass-topbar-start">
            <span className="glass-brand">
              <BrandMark />
              {PROTO_PREVIEW && !collapsed ? (
                <span
                  className="proto-badge"
                  title={
                    "这是独立的原型沙箱，使用线上数据的副本；改动不会影响线上。"
                  }
                >
                  {"原型预览"}
                </span>
              ) : null}
            </span>
            {sidebar && !collapsed && scope !== "app" ? (
              <RosterToggle
                className="a-top-collapse-btn ico-btn"
                scope={scope}
              />
            ) : null}
          </div>
          <div className="a-top-stage-bar">
            <div className="a-top-stage-left" />
            <div className="a-top-right glass-topbar-end">
              {bridge ? <TopBarWindowControls /> : null}
            </div>
          </div>
        </>
      )}
    </header>
  );
}

/** 手机顶栏左上角 `☰` 抽屉按钮上的待处理红点：仅在手机模式挂载，避免桌面端多出一份轮询订阅。 */
function MobileDrawerPendingDot() {
  const pending = usePendingActionCount();
  return pending > 0 ? (
    <span aria-hidden className="portrait-pending-dot" />
  ) : null;
}

/** 竖屏（无桌面窗控）右边的搜索按钮：打开左栏抽屉，聚焦抽屉顶部的搜索框（设置 / 管理里先回聊天）。 */
function MobileSearchButton({ scope }: { scope: ShellScope }) {
  const sidebar = useOptionalSidebar();
  const navigate = useNavigate();
  return (
    <button
      aria-label={"搜索会话"}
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
      <IconSearch aria-hidden className="size-4" stroke={1.85} />
    </button>
  );
}

/** The roster element the toggle points its `aria-controls` at. */
export const ROSTER_ID = "chisabot-bot-list";

/**
 * 只用过鼠标的会话里，ToggleTip 在第一次悬停之前不挂 Base UI Tooltip（P2-2，FIX-PLAN §3 4e）。
 *
 * 面板抽屉一打开就一次挂上一批 ToggleTip，每个都带一套 Tooltip store + floating-ui 悬停 / 焦点 hook，
 * 绝大多数从来没被悬停过。现在先只渲染按钮本身，鼠标第一次进来才换成真 Tooltip，并当场打开——
 * Provider 的 `delay` 是 0（routes/__root.tsx），和原来「一进来就出」一样；之后的离开、点击关闭、
 * 再次悬停都交给 Base UI。触屏不开（Base UI 的悬停也是 mouseOnly）。
 *
 * 键盘：一旦有过「键盘导航」（Tab、方向键、Enter / 空格 / Esc 按在非输入框上，或带 Ctrl / ⌘ / Alt
 * 的快捷键；在输入框里打字不算），之后新挂的 ToggleTip 一律直接挂真 Tooltip，已挂着的懒按钮也在这次
 * keydown 里同步换好（早于浏览器移动焦点），所以 Tab / 程序聚焦落到的是真 Trigger，:focus-visible
 * 时照常弹出、焦点不会因为换节点丢掉。兜底：懒按钮拿到 :focus-visible 焦点时当场换成真 Tooltip 并打开，
 * 焦点还给新节点。非 :focus-visible 的焦点本来就不弹（Base UI useFocus 只认 :focus-visible）；
 * 懒按钮被悬停换节点时如果它正拿着焦点，同样把焦点还回去。
 */
let keyboardSeen = false;
const keyboardListeners = new Set<() => void>();
const NAV_KEYS = new Set([
  "Tab",
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "Home",
  "End",
  "Enter",
  " ",
  "Escape",
  "F6",
]);
function isTypingTarget(target: EventTarget | null) {
  if (!(target instanceof HTMLElement)) return false;
  return (
    target.isContentEditable ||
    target.tagName === "INPUT" ||
    target.tagName === "TEXTAREA" ||
    target.tagName === "SELECT"
  );
}
function onFirstKeydown(event: KeyboardEvent) {
  if (keyboardSeen) return;
  const modified = event.ctrlKey || event.metaKey || event.altKey;
  const nav =
    event.key === "Tab" ||
    (NAV_KEYS.has(event.key) && !isTypingTarget(event.target));
  if (!modified && !nav) return;
  keyboardSeen = true;
  window.removeEventListener("keydown", onFirstKeydown, true);
  const pending = [...keyboardListeners];
  keyboardListeners.clear();
  startTransition(() => {
    for (const arm of pending) arm();
  });
}
if (typeof globalThis.window?.addEventListener === "function")
  globalThis.window.addEventListener("keydown", onFirstKeydown, true);

/** 测试用：回到「还没按过键」的状态。 */
export function resetToggleTipKeyboardForTest() {
  keyboardSeen = false;
  keyboardListeners.clear();
  if (typeof globalThis.window?.addEventListener === "function") {
    globalThis.window.removeEventListener("keydown", onFirstKeydown, true);
    globalThis.window.addEventListener("keydown", onFirstKeydown, true);
  }
}

type Armed = { open: boolean; refocus: boolean };

export function ToggleTip({
  label,
  keys,
  children,
  side = "bottom",
}: {
  label: string;
  keys?: string;
  children: ReactElement;
  side?: "bottom" | "left" | "right" | "top";
}) {
  const [armed, setArmed] = useState<Armed | null>(() =>
    keyboardSeen ? { open: false, refocus: false } : null,
  );
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  useExternalConnection(!armed, () => {
    const arm = () => setArmed({ open: false, refocus: false });
    keyboardListeners.add(arm);
    return () => {
      keyboardListeners.delete(arm);
    };
  });
  useLayoutEffect(() => {
    if (armed?.refocus) triggerRef.current?.focus({ preventScroll: true });
  }, [armed]);
  if (!armed) {
    return (
      <LazyTipTrigger
        onArm={(refocus) => setArmed({ open: true, refocus })}
        trigger={children}
      />
    );
  }
  return (
    <Tooltip defaultOpen={armed.open}>
      <TooltipTrigger ref={triggerRef} render={children} />
      <TooltipContent disableAnchorTracking side={side} sideOffset={8}>
        {label}
        {keys ? <span className="text-background/60">{keys}</span> : null}
      </TooltipContent>
    </Tooltip>
  );
}

type TipTriggerProps = {
  onPointerEnter?: (event: PointerEvent<HTMLElement>) => void;
  onPointerDown?: (event: PointerEvent<HTMLElement>) => void;
  onPointerUp?: (event: PointerEvent<HTMLElement>) => void;
  onMouseEnter?: (event: MouseEvent<HTMLElement>) => void;
  onMouseLeave?: (event: MouseEvent<HTMLElement>) => void;
  onMouseDown?: (event: MouseEvent<HTMLElement>) => void;
  onClick?: (event: MouseEvent<HTMLElement>) => void;
  onFocus?: (event: FocusEvent<HTMLElement>) => void;
  "data-slot"?: string;
};

/**
 * 鼠标移入后的悬停意图确认窗口（ms）：
 * 快速移入并点击（Playwright 1–15ms / 真人 20–70ms）时，`onPointerDown` 会同步取消待执行的 arm，
 * 避免在 `pointerdown` 与 `mousedown` 之间卸载重挂 `<button>` 吞掉 `click`；真正悬停 ≥ 80ms 再挂载 Tooltip。
 */
const HOVER_ARM_DELAY_MS = 80;

function matchesFocusVisible(el: Element) {
  try {
    return el.matches(":focus-visible");
  } catch {
    return false;
  }
}

/**
 * 还没挂 Tooltip 时的按钮：原样渲染，只多接「鼠标停留悬停」和「第一次 :focus-visible 焦点」。
 * 用 mouseenter（和 Base UI 悬停 hook 同一个事件，内容在静止的指针下移过来也算），触屏的兼容
 * mouseenter 按前面 pointer 事件的 pointerType 排除；按下期间严禁切换节点以免吞掉 click。
 */
function LazyTipTrigger({
  trigger,
  onArm,
}: {
  trigger: ReactElement;
  onArm: (refocus: boolean) => void;
}) {
  const own = trigger.props as TipTriggerProps;
  const pointerType = useRef<string | undefined>(undefined);
  const hoverTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pressing = useRef(false);
  const releaseCleanup = useRef<(() => void) | null>(null);

  const clearHoverTimer = () => {
    if (hoverTimer.current !== null) {
      clearTimeout(hoverTimer.current);
      hoverTimer.current = null;
    }
  };
  const clearPressListeners = () => {
    releaseCleanup.current?.();
    releaseCleanup.current = null;
  };
  const beginPress = (ownerWindow: Window | null | undefined) => {
    clearHoverTimer();
    pressing.current = true;
    clearPressListeners();
    if (!ownerWindow) return;
    const endPress = () => {
      pressing.current = false;
      clearPressListeners();
    };
    ownerWindow.addEventListener("pointerup", endPress, { once: true });
    ownerWindow.addEventListener("pointercancel", endPress, { once: true });
    ownerWindow.addEventListener("mouseup", endPress, { once: true });
    releaseCleanup.current = () => {
      ownerWindow.removeEventListener("pointerup", endPress);
      ownerWindow.removeEventListener("pointercancel", endPress);
      ownerWindow.removeEventListener("mouseup", endPress);
    };
  };

  useExternalConnection(true, () => () => {
    clearHoverTimer();
    clearPressListeners();
    pressing.current = false;
  });

  return cloneElement(trigger as ReactElement<TipTriggerProps>, {
    "data-slot": own["data-slot"] ?? "tooltip-trigger",
    onPointerEnter: (event: PointerEvent<HTMLElement>) => {
      own.onPointerEnter?.(event);
      pointerType.current = event.pointerType;
    },
    onPointerDown: (event: PointerEvent<HTMLElement>) => {
      own.onPointerDown?.(event);
      pointerType.current = event.pointerType;
      beginPress(event.currentTarget.ownerDocument.defaultView);
    },
    onMouseDown: (event: MouseEvent<HTMLElement>) => {
      own.onMouseDown?.(event);
      beginPress(event.currentTarget.ownerDocument.defaultView);
    },
    onPointerUp: (event: PointerEvent<HTMLElement>) => {
      own.onPointerUp?.(event);
      pressing.current = false;
      clearPressListeners();
    },
    onClick: (event: MouseEvent<HTMLElement>) => {
      pressing.current = false;
      clearPressListeners();
      own.onClick?.(event);
    },
    onMouseEnter: (event: MouseEvent<HTMLElement>) => {
      own.onMouseEnter?.(event);
      if (pointerType.current === "touch" || pressing.current) return;
      const el = event.currentTarget;
      clearHoverTimer();
      hoverTimer.current = setTimeout(() => {
        hoverTimer.current = null;
        if (pressing.current || !el.isConnected) return;
        onArm(el.ownerDocument.activeElement === el);
      }, HOVER_ARM_DELAY_MS);
    },
    onMouseLeave: (event: MouseEvent<HTMLElement>) => {
      own.onMouseLeave?.(event);
      clearHoverTimer();
    },
    onFocus: (event: FocusEvent<HTMLElement>) => {
      own.onFocus?.(event);
      if (pressing.current) return;
      if (matchesFocusVisible(event.currentTarget)) {
        clearHoverTimer();
        onArm(true);
      }
    },
  });
}

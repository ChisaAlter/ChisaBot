import { IconMenu2, IconSearch } from "@tabler/icons-react";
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
import { WorkingCrewStrip } from "@/components/layout/working-crew-strip";
import { useOptionalSidebar } from "@/components/ui/sidebar";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { useExternalConnection } from "@/hooks";
import { currentUserQueryOptions } from "@/lib/auth/queries";
import {
  canCompact,
  type DesktopWindowBridge,
  desktopWindow,
  triggerCompactToggle,
  triggerMaximizeToggle,
  useDesktopWindow,
} from "@/lib/desktop-window";
import { usePendingActionCount } from "@/lib/pending-actions";
import { presenceRef } from "@/lib/presence-flag";
import { PROTO_PREVIEW } from "@/lib/proto-preview";
import { requestSidebarSearchFocus } from "@/lib/sidebar-search";
import { useSimpleMode } from "@/lib/simple-mode";
import { cn } from "@/lib/utils";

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
 * 顶栏：电脑上只有左上角的品牌文字（ChisaBot）和 PC 无边框窗口的 — □ ✕。
 *
 * 电脑与手机的身份入口统一只在左栏最底下的账号卡（手机抽屉底部同样是 `AccountCard`，不在右上角重复画头像）；
 * 搜索会话在左栏卡片顶部；左栏开关在左栏卡片右上角（收起时在 80px 列顶），和右栏「面板」开关对称（#374 回退，DESIGN.md §9.1）。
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

export function GlassTopBar({ scope = "app" }: { scope?: ShellScope }) {
  const sidebar = useOptionalSidebar();
  const mobile = Boolean(sidebar?.isMobile);
  const simpleMode = useSimpleMode();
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
      className="glass-topbar"
      ref={presenceRef("has-topbar")}
      data-scope={scope}
      // 左栏收起 / PC 标题按钮个数直接写在顶栏上，CSS 不用挂在整个外壳上的 :has()（流式输出时会触发整页样式重算）。
      data-sidebar={sidebar && !mobile ? sidebar.state : undefined}
      data-winctrls={
        bridge
          ? // macOS 的关闭 / 最小化 / 最大化是系统红绿灯（左上），这里只剩「小窗模式」一个按钮。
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
                  "a,button,input,label,[role=menu]",
                )
              )
                return;
              triggerMaximizeToggle(bridge);
            }
          : undefined
      }
    >
      <div className="glass-topbar-start">
        {mobile ? (
          <button
            aria-label={`打开${drawerLabel}`}
            className="hk-circle hk-top-ico"
            onClick={() => sidebar?.setOpenMobile(true)}
            type="button"
          >
            <IconMenu2 className="hk-circle-ico" />
            <MobileDrawerPendingDot />
          </button>
        ) : (
          <span className="glass-brand">
            <BrandMark avatar={false} />
          </span>
        )}
        {PROTO_PREVIEW && !mobile && !simpleMode ? (
          <span
            className="proto-badge"
            title={"这是独立的原型沙箱，使用线上数据的副本；改动不会影响线上。"}
          >
            {"原型预览"}
          </span>
        ) : null}
      </div>
      <div className="glass-topbar-mid absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2">
        {scope === "app" && !mobile && !simpleMode ? (
          <WorkingCrewStrip />
        ) : null}
      </div>
      <div className="glass-topbar-end">
        {mobile ? <MobileSearchButton scope={scope} /> : null}
      </div>
      {bridge ? <TopBarWindowControls /> : null}
    </header>
  );
}

/** 手机顶栏左上角 `☰` 抽屉按钮上的待处理红点：仅在手机模式挂载，避免桌面端多出一份轮询订阅。 */
function MobileDrawerPendingDot() {
  const pending = usePendingActionCount();
  return pending > 0 ? <span aria-hidden className="glass-avatar-dot" /> : null;
}

/** 手机顶栏右边的搜索按钮：打开左栏抽屉，聚焦抽屉顶部的搜索框（设置 / 管理里先回聊天）。 */
function MobileSearchButton({ scope }: { scope: ShellScope }) {
  const sidebar = useOptionalSidebar();
  const navigate = useNavigate();
  return (
    <button
      aria-label={"搜索会话"}
      className="hk-circle hk-top-ico"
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
      <IconSearch className="hk-circle-ico" />
    </button>
  );
}

const COMPACT_KEYS = /Mac/.test(navigator.userAgent) ? "⌘⇧M" : "Ctrl+Shift+M";

/**
 * PC 无边框窗口右上角：Windows 11 传统标题按钮（46×40，贴在窗口右上角，无胶囊底）；关闭悬停 #c42b1c 红底白字。
 * 最左边是「小窗模式 / 恢复窗口」（DESIGN.md §36，PC 客户端支持时才有）；小窗里四个按钮收窄到 36px。
 */
export const WindowControls = memo(function WindowControls({
  bridge,
  maximized,
  compact = false,
}: {
  bridge: DesktopWindowBridge;
  maximized: boolean;
  compact?: boolean;
}) {
  const compactLabel = compact ? "恢复窗口" : "小窗模式";
  const isMac = bridge.platform === "darwin";
  // macOS 的窗口控制是系统红绿灯；没有小窗按钮时这一组整个不渲染。
  if (isMac && !canCompact(bridge)) return null;
  return (
    // biome-ignore lint/a11y/useSemanticElements: 自绘 ARIA 控件（分段 / 分组 / 列表），样式与 roving-tabindex 键盘约定见 ui/segmented.tsx，原生元素换不了
    <div
      aria-label={"窗口"}
      className="win-ctrls"
      data-count={isMac ? 1 : canCompact(bridge) ? 4 : 3}
      data-surface="bubble"
      role="group"
    >
      {canCompact(bridge) ? (
        <button
          aria-label={compactLabel}
          aria-pressed={compact}
          className="win-ctrl is-compact-toggle"
          onClick={() => triggerCompactToggle(bridge)}
          title={`${compactLabel}（${COMPACT_KEYS}）`}
          type="button"
        >
          {compact ? (
            // 恢复窗口：一台横放的显示器。
            <svg
              aria-hidden
              fill="none"
              height="10"
              viewBox="0 0 10 10"
              width="10"
            >
              <rect
                height="6"
                rx="1.2"
                stroke="currentColor"
                strokeWidth="1.25"
                width="8.4"
                x="0.8"
                y="0.9"
              />
              <path
                d="M3.2 9.1h3.6"
                stroke="currentColor"
                strokeLinecap="round"
                strokeWidth="1.25"
              />
            </svg>
          ) : (
            // 小窗模式：一部竖放的手机。
            <svg
              aria-hidden
              fill="none"
              height="10"
              viewBox="0 0 10 10"
              width="10"
            >
              <rect
                height="8.6"
                rx="1.4"
                stroke="currentColor"
                strokeWidth="1.25"
                width="5.6"
                x="2.2"
                y="0.7"
              />
              <path
                d="M4.3 7.4h1.4"
                stroke="currentColor"
                strokeLinecap="round"
                strokeWidth="1.25"
              />
            </svg>
          )}
        </button>
      ) : null}
      {/* macOS：系统红绿灯在窗口左上角，这三个按钮不画。 */}
      {isMac ? null : (
        <>
          <button
            aria-label={"最小化"}
            className="win-ctrl"
            onClick={() => bridge.minimize()}
            title={"最小化"}
            type="button"
          >
            <svg aria-hidden height="10" viewBox="0 0 10 10" width="10">
              <path
                d="M1 5.5h8"
                stroke="currentColor"
                strokeLinecap="round"
                strokeWidth="1.25"
              />
            </svg>
          </button>
          <button
            aria-label={maximized ? "还原" : "最大化"}
            className="win-ctrl"
            onClick={() => triggerMaximizeToggle(bridge)}
            title={maximized ? "还原" : "最大化"}
            type="button"
          >
            {maximized ? (
              <svg
                aria-hidden
                fill="none"
                height="10"
                viewBox="0 0 10 10"
                width="10"
              >
                <rect
                  height="6"
                  rx="1.2"
                  stroke="currentColor"
                  strokeWidth="1.25"
                  width="6"
                  x="1"
                  y="3"
                />
                <path
                  d="M3.2 1.2h4.4c.7 0 1.2.5 1.2 1.2v4.4"
                  stroke="currentColor"
                  strokeWidth="1.25"
                />
              </svg>
            ) : (
              <svg
                aria-hidden
                fill="none"
                height="10"
                viewBox="0 0 10 10"
                width="10"
              >
                <rect
                  height="8"
                  rx="1.6"
                  stroke="currentColor"
                  strokeWidth="1.25"
                  width="8"
                  x="1"
                  y="1"
                />
              </svg>
            )}
          </button>
          <button
            aria-label={"关闭"}
            className="win-ctrl is-close"
            onClick={() => bridge.close()}
            title={"关闭"}
            type="button"
          >
            <svg aria-hidden height="10" viewBox="0 0 10 10" width="10">
              <path
                d="M1.5 1.5l7 7M8.5 1.5l-7 7"
                stroke="currentColor"
                strokeLinecap="round"
                strokeWidth="1.25"
              />
            </svg>
          </button>
        </>
      )}
    </div>
  );
});

/** The roster element the toggle points its `aria-controls` at. */
export const ROSTER_ID = "chisabot-bot-list";
export const PANEL_RAIL_ID = "chisabot-panel-rail";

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

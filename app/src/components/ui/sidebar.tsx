"use client";

import { mergeProps } from "@base-ui/react/merge-props";
import { useRender } from "@base-ui/react/use-render";
import { IconLayoutSidebar, IconX } from "@tabler/icons-react";
import { cva, type VariantProps } from "class-variance-authority";
import * as React from "react";
import { Button } from "@/components/ui/button";
import {
  Sheet,
  SheetClose,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { useDeferWhileResizing, useIsMobile, useWindowEvent } from "@/hooks";
import { isComposing } from "@/lib/composing";
import { isPhone } from "@/lib/device";
import { keyOf } from "@/lib/hotkeys/hotkeys";
import { useT } from "@/lib/i18n";
import { useBackDismiss } from "@/lib/overlay-back";
import { usePresenceFlag } from "@/lib/presence-flag";
import { cn } from "@/lib/utils";

const SIDEBAR_WIDTH = "16rem";
// 手机尺寸抽屉（Hark 手机端）：85% 视口宽，最多 320px。
const SIDEBAR_WIDTH_MOBILE = "min(85vw, 320px)";
const SIDEBAR_WIDTH_ICON = "3rem";
const SIDEBAR_KEYBOARD_SHORTCUT = "b";

type SidebarStateContextProps = {
  state: "expanded" | "collapsed";
  open: boolean;
  openMobile: boolean;
  isMobile: boolean;
  sidebarWidth: string;
};

type SidebarActionsContextProps = {
  setOpen: (open: boolean | ((value: boolean) => boolean)) => void;
  setOpenMobile: React.Dispatch<React.SetStateAction<boolean>>;
  toggleSidebar: () => void;
};

type SidebarContextProps = SidebarStateContextProps & SidebarActionsContextProps;

type SidebarStyle = React.CSSProperties & {
  "--sidebar-width"?: string;
};

const SidebarStateContext = React.createContext<SidebarStateContextProps | null>(
  null,
);
const SidebarActionsContext =
  React.createContext<SidebarActionsContextProps | null>(null);

function useSidebarActions() {
  const actions = React.useContext(SidebarActionsContext);
  if (!actions) {
    throw new Error("必须在 SidebarProvider 内部使用 useSidebarActions。");
  }
  return actions;
}

function useOptionalSidebarActions() {
  return React.useContext(SidebarActionsContext);
}

function useSidebar(): SidebarContextProps {
  const state = React.useContext(SidebarStateContext);
  const actions = React.useContext(SidebarActionsContext);
  if (!state || !actions) {
    throw new Error("必须在 SidebarProvider 内部使用 useSidebar。");
  }

  return React.useMemo(() => ({ ...state, ...actions }), [state, actions]);
}

/**
 * The sidebar's state, or null where there is no sidebar.
 *
 * `useSidebar` throwing is right for a part OF a sidebar, where its absence is a wiring bug. A
 * control that merely offers to toggle one is the other case: `PageShell` sits inside the three
 * shells today, and a screen that renders it outside one is a layout choice rather than a defect.
 * Throwing there would take a whole screen down over a button that should simply not be drawn.
 */
function useOptionalSidebar(): SidebarContextProps | null {
  const state = React.useContext(SidebarStateContext);
  const actions = React.useContext(SidebarActionsContext);
  return React.useMemo(
    () => (state && actions ? { ...state, ...actions } : null),
    [state, actions],
  );
}

/**
 * 手机抽屉里的导航项点完要收起抽屉（M3-1 / M3-11）：同一个 scope 里换页时 CloseDrawerOnScope 不会关，
 * 抽屉就盖在新页面上。桌面侧栏或抽屉没开时什么也不做；不在 SidebarProvider 里时也安全。
 */
function useCloseMobileDrawer() {
  const sidebar = useOptionalSidebar();
  return React.useCallback(() => {
    if (!(sidebar?.isMobile && sidebar.openMobile)) return;
    // 推迟一拍再关：路由的 history.push 在微任务里才落地。同一事件里就关的话，抽屉的
    // useBackDismiss 清理会看到标记记录还在最上面并 history.back()，把刚点的导航退掉。
    const { setOpenMobile } = sidebar;
    window.setTimeout(() => setOpenMobile(false), 0);
  }, [sidebar]);
}

/**
 * Sidebar state, uncontrolled by default.
 *
 * This vendored file used to write a `sidebar_state` cookie on every toggle, so a server-rendered
 * shell could paint the right width on its first byte. Nothing renders this app on a server and
 * nothing ever read the cookie back, so the preference lives in `lib/sidebar.ts` and the shells
 * drive `open`/`onOpenChange` through `layout/sidebar-shell.tsx` instead. Re-adding the cookie would
 * stand a second, staler answer beside that one.
 */
function SidebarProvider({
  defaultOpen = true,
  open: openProp,
  onOpenChange: setOpenProp,
  className,
  style,
  children,
  ...props
}: React.ComponentProps<"div"> & {
  defaultOpen?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  const isMobile = useIsMobile();
  const [openMobile, setOpenMobile] = React.useState(false);
  const sidebarWidth =
    (style as SidebarStyle | undefined)?.["--sidebar-width"] ?? SIDEBAR_WIDTH;

  // This is the internal state of the sidebar.
  // We use openProp and setOpenProp for control from outside the component.
  const [_open, _setOpen] = React.useState(defaultOpen);
  const open = openProp ?? _open;
  const openRef = React.useRef(open);
  openRef.current = open;
  const isMobileRef = React.useRef(isMobile);
  isMobileRef.current = isMobile;
  const setOpenPropRef = React.useRef(setOpenProp);
  setOpenPropRef.current = setOpenProp;

  const setOpen = React.useCallback(
    (value: boolean | ((value: boolean) => boolean)) => {
      const openState =
        typeof value === "function" ? value(openRef.current) : value;
      if (setOpenPropRef.current) {
        setOpenPropRef.current(openState);
      } else {
        _setOpen(openState);
      }
    },
    [],
  );

  // Helper to toggle the sidebar (stable reference across open/mobile flips).
  const toggleSidebar = React.useCallback(() => {
    if (isMobileRef.current) {
      setOpenMobile((prev) => !prev);
    } else {
      setOpen((prev) => !prev);
    }
  }, [setOpen]);

  // Adds a keyboard shortcut to toggle the sidebar.
  useWindowEvent("keydown", (event: KeyboardEvent) => {
    // `keyOf` rather than `key`, as the app's own shortcuts read it: on a layout that writes
    // another script the B key writes "и" or "β", and only its `code` still says B.
    if (
      keyOf(event) === SIDEBAR_KEYBOARD_SHORTCUT &&
      (event.metaKey || event.ctrlKey) &&
      // Ctrl+Alt+B belongs to the right-hand panel column (`lib/panels/rail-open.ts`).
      !event.altKey &&
      !event.shiftKey
    ) {
      event.preventDefault();
      toggleSidebar();
    }
  });

  // We add a state so that we can do data-state="expanded" or "collapsed".
  // This makes it easier to style the sidebar with Tailwind classes.
  const state = open ? "expanded" : "collapsed";

  const stateValue = React.useMemo<SidebarStateContextProps>(
    () => ({
      state,
      open,
      isMobile,
      openMobile,
      sidebarWidth,
    }),
    [state, open, isMobile, openMobile, sidebarWidth],
  );

  const actionsValue = React.useMemo<SidebarActionsContextProps>(
    () => ({
      setOpen,
      setOpenMobile,
      toggleSidebar,
    }),
    [setOpen, toggleSidebar],
  );

  return (
    <SidebarActionsContext value={actionsValue}>
      <SidebarStateContext value={stateValue}>
        <div
          data-slot="sidebar-wrapper"
          style={
            {
              "--sidebar-width": SIDEBAR_WIDTH,
              "--sidebar-width-icon": SIDEBAR_WIDTH_ICON,
              ...style,
            } as React.CSSProperties
          }
          className={cn("group/sidebar-wrapper flex min-h-svh w-full", className)}
          {...props}
        >
          {children}
        </div>
      </SidebarStateContext>
    </SidebarActionsContext>
  );
}

function Sidebar({
  side = "left",
  variant = "sidebar",
  collapsible = "offcanvas",
  className,
  mobileWidth,
  drawerClassName,
  children,
  dir,
  parked = false,
  ...props
}: React.ComponentProps<"div"> & {
  side?: "left" | "right";
  variant?: "sidebar" | "floating" | "inset";
  collapsible?: "offcanvas" | "icon" | "none";
  /** 窄窗抽屉的宽度表达式（写入抽屉自身 --sidebar-width）；不传沿用桌面列宽推导。 */
  mobileWidth?: string;
  /** 窄窗抽屉容器上的附加布局类名（Sheet portal 到 body，默认不吃 Sidebar 外层 className）。 */
  drawerClassName?: string;
  /**
   * 挂着但这会儿不是当前的左栏（聊天左栏在设置 / 管理里留着不卸载，`LeftRail`）：不接返回键、不拨
   * `has-collapsed-sidebar`、手机抽屉不跟着 `openMobile` 打开——这些都归当前那个左栏。外面那层负责把它藏起来。
   */
  parked?: boolean;
}) {
  const { isMobile, state, openMobile, setOpenMobile, sidebarWidth } =
    useSidebar();
  const desktopContentReady = useDeferWhileResizing(
    !isMobile && collapsible !== "none",
  );
  // 返回键 / 浏览器返回先关抽屉（CB-098，lib/overlay-back.ts）。
  useBackDismiss(
    !parked && isMobile && openMobile && collapsible !== "none",
    () => setOpenMobile(false),
  );
  // 桌面侧栏收起时拨 `<body data-has-collapsed-sidebar>`（§41 ③）：以前用
  // `.glass-shell:has([data-slot="sidebar"][data-state="collapsed"])`，每次侧栏 / 任何 data-slot 元素挂上卸下都要在外壳上重算 :has。
  usePresenceFlag(
    "has-collapsed-sidebar",
    "body",
    !parked && collapsible !== "none" && !isMobile && state === "collapsed",
  );

  if (collapsible === "none") {
    return (
      <div
        data-slot="sidebar"
        className={cn(
          "flex h-full w-(--sidebar-width) flex-col bg-sidebar text-sidebar-foreground",
          className,
        )}
        {...props}
      >
        {children}
      </div>
    );
  }

  if (isMobile) {
    const phone = isPhone();
    return (
      <Sheet
        open={openMobile && !parked}
        onOpenChange={(next, details) => {
          if (parked) return;
          // CB-106 r2：输入法组字时的 Esc 是取消候选词，不关抽屉（360 宽左栏是抽屉）。
          if (
            !next &&
            details?.reason === "escape-key" &&
            isComposing(details.event)
          ) {
            details.cancel?.();
            return;
          }
          setOpenMobile(next);
        }}
        {...props}
      >
        <SheetContent
          dir={dir}
          data-sidebar="sidebar"
          data-slot="sidebar"
          data-mobile="true"
          data-surface="elevated"
          // 统一抽屉表面与拓扑：所有移动端/窄窗（isMobile <=768px）统一采用全高 .hk-drawer，干净覆盖顶栏与灵动岛。
          className={cn(
            "sidebar-mobile-sheet w-(--sidebar-width)! max-w-none! min-w-0 p-0 text-sidebar-foreground glass hk-drawer bg-sidebar",
            drawerClassName,
          )}
          overlayClassName="hk-drawer-overlay"
          showCloseButton={false}
          style={
            {
              "--sidebar-width":
                mobileWidth ??
                (phone ? SIDEBAR_WIDTH_MOBILE : `min(85vw, ${sidebarWidth})`),
            } as React.CSSProperties
          }
          side={side}
        >
          <SheetHeader className="sr-only">
            <SheetTitle>{"侧边栏"}</SheetTitle>
            <SheetDescription>{"显示移动侧边栏。"}</SheetDescription>
          </SheetHeader>
          <div className="sidebar-mobile-head">
            <SheetClose
              aria-label={"关闭侧栏"}
              className="sidebar-mobile-close"
              data-testid="sidebar-drawer-close"
              title={"关闭侧栏"}
            >
              <IconX aria-hidden className="size-[18px]" />
            </SheetClose>
          </div>
          <div className="flex min-h-0 w-full min-w-0 flex-1 flex-col *:min-w-0 *:max-w-full">
            {children}
          </div>
        </SheetContent>
      </Sheet>
    );
  }

  return (
    <div
      className="group peer hidden text-sidebar-foreground md:block"
      data-state={state}
      data-collapsible={state === "collapsed" ? collapsible : ""}
      data-variant={variant}
      data-side={side}
      data-slot="sidebar"
    >
      {/* Desktop layout spacer for the fixed sidebar container. */}
      <div
        data-slot="sidebar-gap"
        className={cn(
          "relative w-(--sidebar-width) bg-transparent",
          "group-data-[collapsible=offcanvas]:w-0",
          "group-data-[side=right]:rotate-180",
          variant === "floating" || variant === "inset"
            ? "group-data-[collapsible=icon]:w-[calc(var(--sidebar-width-icon)+(--spacing(4)))]"
            : "group-data-[collapsible=icon]:w-(--sidebar-width-icon)",
        )}
      />
      <div
        data-slot="sidebar-container"
        data-side={side}
        className={cn(
          "fixed inset-y-0 z-10 hidden h-svh w-(--sidebar-width) data-[side=left]:left-0 data-[side=left]:group-data-[collapsible=offcanvas]:left-[calc(var(--sidebar-width)*-1)] data-[side=right]:right-0 data-[side=right]:group-data-[collapsible=offcanvas]:right-[calc(var(--sidebar-width)*-1)] md:flex",
          // Adjust the padding for floating and inset variants.
          variant === "floating" || variant === "inset"
            ? "p-2 group-data-[collapsible=icon]:w-[calc(var(--sidebar-width-icon)+(--spacing(4))+2px)]"
            : "group-data-[collapsible=icon]:w-(--sidebar-width-icon) group-data-[side=left]:border-r group-data-[side=right]:border-l",
          className,
        )}
        {...props}
      >
        <div
          data-sidebar="sidebar"
          data-slot="sidebar-inner"
          className="flex size-full flex-col bg-sidebar group-data-[variant=floating]:rounded-lg group-data-[variant=floating]:shadow-sm group-data-[variant=floating]:ring-1 group-data-[variant=floating]:ring-sidebar-border"
        >
          {desktopContentReady ? children : null}
        </div>
      </div>
    </div>
  );
}

function SidebarTrigger({
  className,
  onClick,
  ...props
}: React.ComponentProps<typeof Button>) {
  const { toggleSidebar } = useSidebar();
  const t = useT();

  return (
    <Button
      data-sidebar="trigger"
      data-slot="sidebar-trigger"
      variant="ghost"
      size="icon-sm"
      className={cn(className)}
      onClick={(event) => {
        onClick?.(event);
        toggleSidebar();
      }}
      {...props}
    >
      <IconLayoutSidebar />
      <span className="sr-only">{t("sidebar.toggle")}</span>
    </Button>
  );
}

function SidebarRail({ className, ...props }: React.ComponentProps<"button">) {
  const { toggleSidebar } = useSidebar();
  const t = useT();

  return (
    <button
      data-sidebar="rail"
      data-slot="sidebar-rail"
      aria-label={t("sidebar.toggle")}
      tabIndex={-1}
      onClick={toggleSidebar}
      title={t("sidebar.toggle")}
      className={cn(
        "absolute inset-y-0 z-bottom-pill hidden w-4 transition-colors duration-150 ease-out group-data-[side=left]:-right-4 group-data-[side=right]:left-0 after:absolute after:inset-y-0 after:start-1/2 after:w-[2px] after:transition-colors after:duration-150 hover:after:bg-sidebar-border sm:flex ltr:-translate-x-1/2 rtl:-translate-x-1/2",
        "in-data-[side=left]:cursor-w-resize in-data-[side=right]:cursor-e-resize",
        "[[data-side=left][data-state=collapsed]_&]:cursor-e-resize [[data-side=right][data-state=collapsed]_&]:cursor-w-resize",
        "group-data-[collapsible=offcanvas]:translate-x-0 group-data-[collapsible=offcanvas]:after:left-full hover:group-data-[collapsible=offcanvas]:bg-sidebar",
        "[[data-side=left][data-collapsible=offcanvas]_&]:-right-2",
        "[[data-side=right][data-collapsible=offcanvas]_&]:-left-2",
        className,
      )}
      {...props}
    />
  );
}

function SidebarHeader({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="sidebar-header"
      data-sidebar="header"
      className={cn("flex flex-col gap-2 p-2", className)}
      {...props}
    />
  );
}

function SidebarContent({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="sidebar-content"
      data-sidebar="content"
      className={cn(
        "no-scrollbar flex min-h-0 flex-1 flex-col gap-0 overflow-auto group-data-[collapsible=icon]:overflow-hidden",
        className,
      )}
      {...props}
    />
  );
}

function SidebarGroup({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="sidebar-group"
      data-sidebar="group"
      className={cn("relative flex w-full min-w-0 flex-col p-2", className)}
      {...props}
    />
  );
}

function SidebarGroupContent({
  className,
  ...props
}: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="sidebar-group-content"
      data-sidebar="group-content"
      className={cn("w-full text-sm", className)}
      {...props}
    />
  );
}

function SidebarMenu({ className, ...props }: React.ComponentProps<"ul">) {
  return (
    <ul
      data-slot="sidebar-menu"
      data-sidebar="menu"
      className={cn("flex w-full min-w-0 flex-col gap-0", className)}
      {...props}
    />
  );
}

function SidebarMenuItem({ className, ...props }: React.ComponentProps<"li">) {
  return (
    <li
      data-slot="sidebar-menu-item"
      data-sidebar="menu-item"
      className={cn("group/menu-item relative", className)}
      {...props}
    />
  );
}

const sidebarMenuButtonVariants = cva(
  "peer/menu-button group/menu-button flex w-full items-center gap-2 overflow-hidden rounded-md p-2 text-left text-sm outline-hidden transition-[width,height,padding] [[data-sidebar=menu-item]:has([data-sidebar=menu-action])_&]:pr-8 group-data-[collapsible=icon]:size-8! group-data-[collapsible=icon]:p-2! hover:bg-sidebar-accent hover:text-sidebar-accent-foreground active:bg-sidebar-accent active:text-sidebar-accent-foreground disabled:pointer-events-none disabled:opacity-50 aria-disabled:pointer-events-none aria-disabled:opacity-50 data-open:hover:bg-sidebar-accent data-open:hover:text-sidebar-accent-foreground data-active:bg-sidebar-accent data-active:font-medium data-active:text-sidebar-accent-foreground [&_svg]:size-4 [&_svg]:shrink-0 [&>span:last-child]:truncate",
  {
    variants: {
      variant: {
        default: "hover:bg-sidebar-accent hover:text-sidebar-accent-foreground",
        outline:
          "bg-background shadow-[0_0_0_1px_var(--sidebar-border)] hover:bg-sidebar-accent hover:text-sidebar-accent-foreground hover:shadow-[0_0_0_1px_var(--sidebar-accent)]",
      },
      size: {
        default: "h-8 text-sm",
        sm: "h-7 text-xs",
        lg: "h-12 text-sm group-data-[collapsible=icon]:p-0!",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  },
);

function SidebarMenuButton({
  render,
  isActive = false,
  variant = "default",
  size = "default",
  tooltip,
  className,
  ...props
}: useRender.ComponentProps<"button"> &
  React.ComponentProps<"button"> & {
    isActive?: boolean;
    tooltip?: string | React.ComponentProps<typeof TooltipContent>;
  } & VariantProps<typeof sidebarMenuButtonVariants>) {
  const { isMobile, state } = useSidebar();
  const comp = useRender({
    defaultTagName: "button",
    props: mergeProps<"button">(
      {
        className: cn(sidebarMenuButtonVariants({ variant, size }), className),
      },
      props,
    ),
    render: !tooltip ? render : <TooltipTrigger render={render} />,
    state: {
      slot: "sidebar-menu-button",
      sidebar: "menu-button",
      size,
      active: isActive,
    },
  });

  if (!tooltip) {
    return comp;
  }

  if (typeof tooltip === "string") {
    tooltip = {
      children: tooltip,
    };
  }

  return (
    <Tooltip>
      {comp}
      <TooltipContent
        side="right"
        align="center"
        hidden={state !== "collapsed" || isMobile}
        {...tooltip}
      />
    </Tooltip>
  );
}

export {
  Sidebar,
  SidebarContent,
  SidebarGroup,
  SidebarGroupContent,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarProvider,
  SidebarRail,
  SidebarTrigger,
  useCloseMobileDrawer,
  useOptionalSidebar,
  useOptionalSidebarActions,
  useSidebar,
  useSidebarActions,
};

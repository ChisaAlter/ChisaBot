import {
  IconArrowRight,
  IconChevronRight,
  IconExternalLink,
  IconLayoutSidebarLeftExpand,
  IconX,
} from "@tabler/icons-react";
import {
  Link,
  type LinkOptions,
  useRouter,
  useRouterState,
} from "@tanstack/react-router";
import type * as React from "react";
import { memo, useCallback, useLayoutEffect, useRef, useState } from "react";
import {
  AccountDock,
  AccountMenu,
  computeMiniTipPos,
  MiniTipPortal,
  type MiniTipState,
} from "@/components/layout/account-menu";
import { rosterIdForScope } from "@/components/layout/roster-scope";
import { preloadSidebarForTarget } from "@/components/layout/sidebar-preload";
import { GlassLens } from "@/components/ui/liquid-glass";
import { SmoothCollapse } from "@/components/ui/motion-primitives";
import {
  Sidebar,
  SidebarContent,
  SidebarRail,
  useCloseMobileDrawer,
  useOptionalSidebar,
} from "@/components/ui/sidebar";
import {
  useExternalConnection,
  useResizeObserver,
  useWindowEvent,
} from "@/hooks";
import { useT } from "@/lib/i18n";
import { scrollIntoViewWithinAsync } from "@/lib/scroll-within";
import { cn } from "@/lib/utils";

/**
 * The left column for settings and admin (DESIGN.md §11 左栏行 / §13).
 *
 * Same family as the chat roster: one L1 glass card (area title on top — no "返回应用" pill since v3)
 * holding grouped `nav-row`s, a footer, and — collapsed with Ctrl+B — the same 80px rail of icon
 * tiles the roster turns into. Only the rows differ: sections instead of Bots.
 */
export type RailItem = {
  title: string;
  /** Second line under the title (settings sections); admin rows are single-line. */
  sub?: string;
  icon: React.ComponentType<{ className?: string }>;
  /** Lights only on its own route — for an entry whose path prefixes the others'. */
  exact?: boolean;
  selected?: boolean;
} & (
  | { linkOptions: LinkOptions; href?: never }
  | { href: string; linkOptions?: never }
);

export type RailGroup = {
  label?: string;
  items: RailItem[];
  /**
   * 默认折叠的分组（设置 → 高级，DESIGN.md §57）：标题是一个开关，展开状态记在 localStorage；
   * 当前页在组里时总是展开。收起成图标栏时照常列出。
   */
  collapsible?: {
    storageKey: string;
    /**
     * 没记过开关时怎么摆（CB-058，DESIGN.md §71.7）：默认只展开当前页所在的组；当前页不在任何组里时，
     * `defaultOpen` 的组展开。记过就按记的来。
     */
    defaultOpen?: boolean;
    /** 只在桌面左栏折叠；手机抽屉里照常全部列出（抽屉本来就整屏滚动）。 */
    desktopOnly?: boolean;
  };
};

function inGroup(group: RailGroup, pathname: string) {
  return group.items.some((item) => {
    const to = item.linkOptions?.to;
    if (typeof to !== "string") return false;
    /* exact 的行（设置的「我的」组全部指向 /settings 的 hash 分区）只做精确匹配：
       否则 /settings 前缀会让这个组在每个设置页都算「当前所在」，永远无法折叠。 */
    if (item.exact) return pathname === to;
    return pathname === to || pathname.startsWith(`${to}/`);
  });
}

export function SectionRail({
  ariaLabel,
  title,
  groups,
  footerLink,
  header,
  body,
  preferences,
  ...props
}: {
  ariaLabel: string;
  preferences?: boolean;
  /** The area's name at the top of the card (偏好设置 / 管理后台). DESIGN-v3 §6.1. */
  title: string;
  groups: RailGroup[];
  /** The icon button in the footer: the way across to the other area (settings ↔ admin). */
  footerLink?: {
    label: string;
    to: string;
    search?: Record<string, unknown>;
    icon: React.ComponentType<{ className?: string }>;
  };
  /** 标题下面、列表上面的东西（设置搜索框，DESIGN.md §97）。只在展开的左栏里画。 */
  header?: React.ReactNode;
  /** 给了就替换掉分组列表（设置搜索有结果 / 没结果时）。 */
  body?: React.ReactNode;
} & React.ComponentProps<typeof Sidebar>) {
  const t = useT();
  const sidebar = useOptionalSidebar();
  const collapsed = Boolean(
    sidebar && !sidebar.isMobile && sidebar.state === "collapsed",
  );
  const pathname = useRouterState({
    select: (state) => state.location.pathname,
  });
  const scope =
    pathname === "/admin" || pathname.startsWith("/admin/")
      ? "admin"
      : "settings";
  // 只看可折叠的组：当前页在不折叠的组里（设置 →「通用」）时，照样展开 defaultOpen 的那一组。
  const anyHere = groups.some(
    (group) => group.collapsible && inGroup(group, pathname),
  );
  const scrollRef = useRef<HTMLDivElement>(null);
  const cardRef = useRef<HTMLElement>(null);
  // 当前页那一行在可视区外（矮屏、组都展开着）时，打开设置先把它滚进来。
  useExternalConnection(props.parked ? false : pathname || "/", () => {
    // 只滚左栏自己（§98.5）：原生 scrollIntoView 会连藏在下面的聊天一起挪。
    // 不当场读布局（§41 ④）：等浏览器排完版再算，切分类时不再多一次整页强制布局。
    const box = scrollRef.current;
    const row = box?.querySelector<HTMLElement>(".nav-row.is-on");
    if (box && row) return scrollIntoViewWithinAsync(row, { container: box });
  });

  if (preferences && collapsed) return null;
  if (collapsed) {
    const allItems = groups.flatMap((group) => group.items);
    return (
      <Sidebar collapsible="icon" variant="floating" {...props}>
        <SectionMiniRail
          ariaLabel={ariaLabel}
          footerLink={footerLink}
          items={allItems}
          parked={props.parked}
          pathname={pathname}
          scope={scope}
        />
      </Sidebar>
    );
  }

  const isMobileDrawer = Boolean(sidebar?.isMobile);
  const inlineDrawerClose = isMobileDrawer && props.collapsible === "none";

  return (
    <Sidebar
      collapsible={preferences ? "offcanvas" : "icon"}
      variant="floating"
      {...props}
    >
      <SidebarContent
        className="glass-side-full overflow-hidden"
        id={props.parked ? undefined : rosterIdForScope(scope)}
      >
        <nav
          aria-label={ariaLabel}
          className="glass-card glass-side-card a-sidebar-card min-h-0 flex-1"
          data-surface={inlineDrawerClose ? "elevated" : "bare"}
          ref={cardRef}
        >
          {/* DESIGN-v3 §6.1：没有「返回应用」胶囊（顶栏主导航就是回去的路），卡片顶部是区域名；竖屏抽屉不显示品牌头。 */}
          {(!preferences || isMobileDrawer) && (
            <div
              className={cn("rail-title", isMobileDrawer && "rail-title-row")}
            >
              <span className="rail-title-text">{title}</span>
              {inlineDrawerClose ? (
                <button
                  aria-label={t("sidebar.close")}
                  className="sidebar-mobile-close ico-btn"
                  data-testid="sidebar-drawer-close"
                  onClick={() => sidebar?.setOpenMobile(false)}
                  title={t("sidebar.close")}
                  type="button"
                >
                  <IconX aria-hidden className="size-[18px]" />
                </button>
              ) : null}
            </div>
          )}
          {header}
          <div className="glass-side-scroll rail-scroll" ref={scrollRef}>
            <div className="ch-view-enter" key={body ? "search" : "groups"}>
              {body ??
                groups.map((group, gi) =>
                  group.collapsible &&
                  !(group.collapsible.desktopOnly && sidebar?.isMobile) ? (
                    <CollapsibleGroup
                      anyHere={anyHere}
                      first={gi === 0}
                      group={group}
                      here={inGroup(group, pathname)}
                      key={group.label ?? gi}
                    />
                  ) : (
                    <div
                      className={cn("rail-group", gi > 0 && "mt-2")}
                      key={group.label ?? gi}
                    >
                      {group.label ? (
                        <div className="glass-sec">
                          <span>{group.label}</span>
                        </div>
                      ) : null}
                      <div className="rail-list">
                        {group.items.map((item) => (
                          <NavRow item={item} key={item.title} />
                        ))}
                      </div>
                    </div>
                  ),
                )}
            </div>
          </div>
          <RailFooter link={footerLink} />
          {!preferences && <AccountDock anchorRef={cardRef} />}
        </nav>
      </SidebarContent>
      {!preferences && <SidebarRail />}
    </Sidebar>
  );
}

/** 记过的开关：true / false；没记过：null。 */
function readOpen(key: string): boolean | null {
  try {
    const v = window.localStorage.getItem(key);
    return v === "1" ? true : v === "0" ? false : null;
  } catch {
    return null;
  }
}

const CollapsibleGroup = memo(function CollapsibleGroup({
  group,
  anyHere,
  here,
  first,
}: {
  group: RailGroup;
  anyHere: boolean;
  here: boolean;
  first: boolean;
}) {
  const key = group.collapsible?.storageKey ?? "";
  const [stored, setStored] = useState(() => readOpen(key));
  const open =
    here || (stored ?? (!anyHere && Boolean(group.collapsible?.defaultOpen)));
  const toggle = useCallback(() => {
    setStored((prev) => {
      const current =
        prev ?? (!anyHere && Boolean(group.collapsible?.defaultOpen));
      const next = !current;
      try {
        window.localStorage.setItem(key, next ? "1" : "0");
      } catch {
        /* 隐私模式：只在本次会话里记住 */
      }
      return next;
    });
  }, [anyHere, group.collapsible?.defaultOpen, key]);
  return (
    <div className={cn("rail-group", !first && "mt-2")}>
      <button
        aria-expanded={open}
        className="glass-sec rail-sec-toggle"
        disabled={here}
        onClick={toggle}
        type="button"
      >
        <span>{group.label}</span>
        <IconChevronRight
          aria-hidden
          className="rail-sec-chev size-3.5"
          data-open={open || undefined}
        />
      </button>
      <SmoothCollapse open={open}>
        <div className="rail-list">
          {group.items.map((item) => (
            <NavRow item={item} key={item.title} />
          ))}
        </div>
      </SmoothCollapse>
    </div>
  );
});

const NavRow = memo(function NavRow({
  item,
  onSelect,
}: {
  item: RailItem;
  onSelect?: () => void;
}) {
  const closeDrawer = useCloseMobileDrawer();
  const router = useRouter();
  const handleSelect = () => {
    closeDrawer();
    onSelect?.();
  };
  const body = (
    <>
      <span className="nav-row-ico">
        <item.icon className="size-[17px]" />
      </span>
      <span className="nav-row-text">
        <span className="nav-row-t">{item.title}</span>
        {item.sub ? <span className="nav-row-s">{item.sub}</span> : null}
      </span>
      {item.href ? <IconExternalLink className="nav-row-ext size-3.5" /> : null}
    </>
  );
  if (item.href) {
    return (
      <a
        className="nav-row"
        href={item.href}
        onClick={handleSelect}
        rel="noopener noreferrer"
        target="_blank"
      >
        {body}
      </a>
    );
  }
  const opts = item.linkOptions as never;
  const preloadItem = () => {
    preloadSidebarForTarget(item.linkOptions?.to);
    void router.preloadRoute(opts).catch(() => {});
  };
  return (
    <Link
      {...item.linkOptions}
      activeOptions={{
        exact: item.exact ?? false,
        includeHash: item.selected !== undefined,
      }}
      activeProps={{ className: item.selected === false ? "" : "is-on" }}
      aria-current={item.selected ? "page" : undefined}
      className={cn("nav-row", item.selected && "is-on")}
      onClick={handleSelect}
      onFocus={preloadItem}
      onPointerDown={preloadItem}
      onPointerEnter={preloadItem}
    >
      {body}
    </Link>
  );
});

const RailFooter = memo(function RailFooter({
  link,
  onSelect,
}: {
  link?: {
    label: string;
    to: string;
    search?: Record<string, unknown>;
    icon: React.ComponentType<{ className?: string }>;
  };
  onSelect?: () => void;
}) {
  const closeDrawer = useCloseMobileDrawer();
  const router = useRouter();
  if (!link) return null;
  const preloadFooter = () => {
    preloadSidebarForTarget(link.to);
    void router
      .preloadRoute({
        to: link.to,
        search: link.search as never,
      } as never)
      .catch(() => undefined);
  };
  return (
    <div className="rail-foot">
      <Link
        className="rail-switch"
        onClick={() => {
          closeDrawer();
          onSelect?.();
        }}
        onFocus={preloadFooter}
        onPointerDown={preloadFooter}
        onPointerEnter={preloadFooter}
        search={link.search as never}
        to={link.to}
      >
        <link.icon className="size-[17px] shrink-0" />
        <span className="min-w-0 flex-1 truncate">{link.label}</span>
        <IconArrowRight className="rail-switch-arrow size-4" />
      </Link>
    </div>
  );
});

/** 设置/管理收起态 B 方案 58px 纵轴对齐水晶微轨（与聊天微轨统一几何与 GlassLens 透镜轨道）。 */
function SectionMiniRail({
  ariaLabel,
  items,
  parked = false,
  pathname,
  scope,
  footerLink,
}: {
  ariaLabel: string;
  items: RailItem[];
  parked?: boolean;
  pathname: string;
  scope: "settings" | "admin";
  footerLink?: {
    label: string;
    to: string;
    search?: Record<string, unknown>;
    icon: React.ComponentType<{ className?: string }>;
  };
}) {
  const t = useT();
  const sidebar = useOptionalSidebar();
  const router = useRouter();
  const trackRef = useRef<HTMLDivElement | null>(null);
  const itemRefs = useRef<Map<string, HTMLAnchorElement>>(new Map());
  const hasMeasuredRef = useRef(false);

  const activeTitle =
    items.find((item) => {
      const to = item.linkOptions?.to;
      if (typeof to !== "string") return false;
      return item.exact
        ? pathname === to
        : pathname === to || pathname.startsWith(`${to}/`);
    })?.title ?? null;

  const prevActiveRef = useRef<string | null>(activeTitle);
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
      const activeEl = activeTitle
        ? itemRefs.current.get(activeTitle)
        : undefined;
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
    [activeTitle],
  );

  useLayoutEffect(() => {
    if (parked) return;
    const changed = prevActiveRef.current !== activeTitle;
    prevActiveRef.current = activeTitle;
    measureLens(hasMeasuredRef.current && changed);
    hasMeasuredRef.current = true;
  }, [activeTitle, measureLens, parked]);

  useResizeObserver(parked ? null : trackRef, () => measureLens(false));
  useWindowEvent("resize", parked ? null : () => measureLens(false));

  const expandLabel =
    scope === "admin" ? t("sidebar.expandAdmin") : t("sidebar.expandSettings");
  const preloadFooter = () => {
    if (!footerLink) return;
    preloadSidebarForTarget(footerLink.to);
    void router
      .preloadRoute({
        to: footerLink.to,
        search: footerLink.search as never,
      } as never)
      .catch(() => undefined);
  };

  return (
    <nav
      aria-label={ariaLabel}
      className="a-mini-rail mini-rail glass-mini-rail"
      id={parked ? undefined : rosterIdForScope(scope)}
    >
      <div className="mini-tool-group">
        <button
          aria-controls={parked ? undefined : rosterIdForScope(scope)}
          aria-expanded={false}
          aria-label={expandLabel}
          className="mini-tool-btn"
          onBlur={hideTip}
          onClick={() => {
            hideTip();
            sidebar?.toggleSidebar();
          }}
          onFocus={(event) =>
            showTip(event.currentTarget, t("sidebar.expandLeft"))
          }
          onPointerEnter={(event) =>
            showTip(event.currentTarget, t("sidebar.expandLeft"))
          }
          onPointerLeave={hideTip}
          type="button"
        >
          <IconLayoutSidebarLeftExpand aria-hidden className="size-[15px]" />
        </button>
        {footerLink ? (
          <Link
            aria-label={footerLink.label}
            className="mini-tool-btn"
            onBlur={hideTip}
            onClick={hideTip}
            onFocus={(event) => {
              showTip(event.currentTarget, footerLink.label);
              preloadFooter();
            }}
            onPointerDown={preloadFooter}
            onPointerEnter={(event) => {
              showTip(event.currentTarget, footerLink.label);
              preloadFooter();
            }}
            onPointerLeave={hideTip}
            search={footerLink.search as never}
            to={footerLink.to}
          >
            <footerLink.icon className="size-[15px]" />
          </Link>
        ) : null}
      </div>

      <div aria-hidden className="mini-divider" />

      <div className="mini-rail-list" onScroll={hideTip}>
        <div className="mini-bot-track" ref={trackRef}>
          <GlassLens
            animate={lens.animate}
            className="mini-lens"
            offset={lens.offset}
            orientation="vertical"
            visible={lens.ready}
          />
          {items.map((item) => {
            const setItemRef = (el: HTMLAnchorElement | null) => {
              if (el) itemRefs.current.set(item.title, el);
              else itemRefs.current.delete(item.title);
            };
            const isActive = item.title === activeTitle;
            return item.href ? (
              <a
                aria-label={item.title}
                className="mini-bot mini-rail-bot glass-mini-bot"
                href={item.href}
                key={item.title}
                onBlur={hideTip}
                onClick={hideTip}
                onFocus={(event) => showTip(event.currentTarget, item.title)}
                onPointerEnter={(event) =>
                  showTip(event.currentTarget, item.title)
                }
                onPointerLeave={hideTip}
                ref={setItemRef}
                rel="noopener noreferrer"
                target="_blank"
              >
                <item.icon className="size-[17px]" />
              </a>
            ) : (
              <Link
                key={item.title}
                {...item.linkOptions}
                activeOptions={{ exact: item.exact ?? false }}
                activeProps={{ className: "on is-on" }}
                aria-label={item.title}
                className={cn(
                  "mini-bot mini-rail-bot glass-mini-bot",
                  isActive && "on is-on",
                )}
                onBlur={hideTip}
                onClick={hideTip}
                onFocus={(event) => {
                  showTip(event.currentTarget, item.title);
                  preloadSidebarForTarget(item.linkOptions?.to);
                  void router
                    .preloadRoute(item.linkOptions as never)
                    .catch(() => {});
                }}
                onPointerDown={() => {
                  preloadSidebarForTarget(item.linkOptions?.to);
                  void router
                    .preloadRoute(item.linkOptions as never)
                    .catch(() => {});
                }}
                onPointerEnter={(event) => {
                  showTip(event.currentTarget, item.title);
                  preloadSidebarForTarget(item.linkOptions?.to);
                  void router
                    .preloadRoute(item.linkOptions as never)
                    .catch(() => {});
                }}
                onPointerLeave={hideTip}
                ref={setItemRef}
              >
                <item.icon className="size-[17px]" />
              </Link>
            );
          })}
        </div>
      </div>

      <div className="mini-rail-foot">
        <AccountMenu compact />
      </div>
      <MiniTipPortal tip={tip} />
    </nav>
  );
}

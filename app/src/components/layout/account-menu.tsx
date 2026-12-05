import {
  IconAlarm,
  IconChevronRight,
  IconCloud,
  IconDeviceDesktop,
  IconInbox,
  IconLayoutSidebar,
  IconListCheck,
  IconLogout,
  IconMoon,
  IconQrcode,
  IconSettings,
  IconShieldLock,
  IconSun,
  IconUserCircle,
} from "@tabler/icons-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useRouter } from "@tanstack/react-router";
import {
  type ComponentProps,
  memo,
  type ReactNode,
  type RefObject,
  useCallback,
  useMemo,
  useRef,
  useState,
} from "react";
import { GlassAvatar } from "@/components/layout/glass-topbar";
import { useOpenTaskCenter } from "@/components/task-center/task-center-provider";
import { useTheme } from "@/components/theme-provider";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useOptionalSidebar } from "@/components/ui/sidebar";
import { Switch } from "@/components/ui/switch";
import { toast } from "@/components/ui/toast";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { useExternalConnection } from "@/hooks";
import { signOutMutationOptions } from "@/lib/auth/mutations";
import { currentUserQueryOptions } from "@/lib/auth/queries";
import { usePcLocal } from "@/lib/pc-bridge";
import { usePendingActionCount } from "@/lib/pending-actions";
import { PROTO_PREVIEW } from "@/lib/proto-preview";
import {
  setSimpleMode,
  toggleSimpleMode,
  useSimpleMode,
} from "@/lib/simple-mode";
import type { AppearanceMode } from "@/lib/theme";
import { cn } from "@/lib/utils";
import { openAccountDialog, preloadAccountDialog } from "./account-dialogs";

const ACCOUNT_MODE_OPTIONS: readonly {
  value: AppearanceMode;
  shortLabel: string;
  label: string;
}[] = [
  { value: "system", shortLabel: "系统", label: "跟随系统" },
  { value: "light", shortLabel: "浅色", label: "浅色" },
  { value: "dark", shortLabel: "深色", label: "深色" },
];

function nextAppearanceMode(mode: AppearanceMode): AppearanceMode {
  if (mode === "system") return "light";
  if (mode === "light") return "dark";
  return "system";
}

type AccountAnchor = ComponentProps<typeof DropdownMenuContent>["anchor"];

/**
 * 账号入口：左栏底部停靠区（展开整卡底边或收起浮岛快速切换底边），点击弹出账号菜单。
 *
 * 菜单只放「我」的高频入口（DESIGN.md §57 导航收敛）：个人资料 · 设置 · 任务中心 · 定时任务 · 待处理（审批角标）‖ 绑定手机 ‖ 精简模式 · 外观 ‖ 退出登录。
 * 版本号、桌面端更新与服务端更新统一收束至「设置 → 版本与更新」，不占用账号入口与账号菜单。
 */
export function AccountMenu({
  compact = false,
  anchorRef,
  side,
  onMenuOpenChange,
  onNavigate,
}: {
  compact?: boolean;
  /** 展开时菜单贴着左栏卡片：左右边与卡片齐平、同宽（DESIGN.md §34.2）。 */
  anchorRef?: AccountAnchor;
  side?: "top" | "right";
  onMenuOpenChange?: (open: boolean) => void;
  onNavigate?: () => void;
}) {
  const { data: user } = useQuery(currentUserQueryOptions());
  const { mode, setMode } = useTheme();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const router = useRouter();
  const sidebar = useOptionalSidebar();
  const signOut = useMutation(signOutMutationOptions(queryClient));
  const pending = usePendingActionCount();
  const simpleMode = useSimpleMode();
  const [open, setOpen] = useState(false);
  const openTaskCenter = useOpenTaskCenter();
  const resolvedSide = side ?? (compact ? "right" : "top");

  /*
   * 点菜单项去别的页（jank P1-6）：菜单立刻收起、不播退出动画，收起那一帧画出来后马上切页——
   * 不再等代码块加载完（菜单打开时、外壳空闲时就已经在预取），也不把整页渲染塞进点击那一下。
   */
  const [leaving, setLeaving] = useState(false);
  const openRef = useRef(false);
  const onMenuOpenChangeRef = useRef(onMenuOpenChange);
  onMenuOpenChangeRef.current = onMenuOpenChange;
  const setMenuOpen = useCallback(
    (next: boolean) => {
      if (next) {
        setLeaving(false);
        // 菜单打开时只预取最高频的设置主入口与设置左栏；其余菜单项在悬停/聚焦/按压时按需预取，
        // 避免一开头像菜单就并发拉起审批/定时任务/弹窗等十余个无关分包拖垮主线程与连接池。
        void router.preloadRoute({ to: "/settings" }).catch(() => undefined);
        void import("@/components/settings/settings-sidebar").catch(
          () => undefined,
        );
      }
      if (openRef.current !== next) {
        openRef.current = next;
        onMenuOpenChangeRef.current?.(next);
      }
      setOpen(next);
    },
    [router],
  );
  useExternalConnection(open, () => () => {
    if (openRef.current) {
      openRef.current = false;
      onMenuOpenChangeRef.current?.(false);
    }
  });

  const go = (to: string) => {
    setLeaving(true);
    setMenuOpen(false);
    if (sidebar?.isMobile) sidebar.setOpenMobile(false);
    onNavigate?.();
    requestAnimationFrame(() => setTimeout(() => void navigate({ to }), 0));
  };

  const handleSignOut = async () => {
    if (PROTO_PREVIEW) {
      // 沙箱和线上共用一个登录会话：真的退出会把线上也退掉。
      setMenuOpen(false);
      toast.info("原型预览：退出登录已停用（会话与线上共用）");
      return;
    }
    try {
      await signOut.mutateAsync();
      await navigate({ to: "/sign" });
    } catch {
      toast.error("退出失败，请检查网络后重试。");
    }
  };

  // 只显示头像 + 名称；版本号与升级入口统一收束在「设置 → 版本与更新」。
  const name = user?.name || user?.email || "";
  const icon = "size-[18px] shrink-0";

  const trigger = compact ? (
    <button aria-label={"账号与设置"} className="acct-mini" type="button" />
  ) : (
    <button aria-label={"账号与设置"} className="acct-row" type="button" />
  );
  const triggerBody = compact ? (
    <>
      <GlassAvatar ring={false} size={36} />
      {pending > 0 ? <span aria-hidden className="glass-avatar-dot" /> : null}
    </>
  ) : (
    <>
      <span className="acct-ava">
        <GlassAvatar ring={false} size={32} />
        {pending > 0 ? <span aria-hidden className="glass-avatar-dot" /> : null}
      </span>
      <span className="acct-text">
        <span className="acct-name" data-private="">
          {name}
        </span>
      </span>
    </>
  );

  return (
    <DropdownMenu
      // 非模态（jank P1-6）：不铺全屏遮罩，打开 / 关闭不为它量整页布局。
      modal={false}
      onOpenChange={setMenuOpen}
      open={open}
    >
      {compact ? (
        <Tooltip>
          <TooltipTrigger render={<DropdownMenuTrigger render={trigger} />}>
            {triggerBody}
          </TooltipTrigger>
          <TooltipContent side={"right"} sideOffset={10}>
            {name || "账号"}
          </TooltipContent>
        </Tooltip>
      ) : (
        <DropdownMenuTrigger render={trigger}>
          {triggerBody}
        </DropdownMenuTrigger>
      )}
      <DropdownMenuContent
        align={resolvedSide === "right" ? "end" : "start"}
        anchor={anchorRef}
        className={cn(
          "glass-pop acct-pop",
          leaving && "is-leaving",
          resolvedSide === "right" ? "w-[264px]" : "is-flush",
        )}
        collisionPadding={
          resolvedSide === "right"
            ? { top: 56, bottom: 16, left: 16, right: 16 }
            : undefined
        }
        side={resolvedSide}
        sideOffset={8}
      >
        <DropdownMenuGroup>
          <DropdownMenuLabel className="acct-pop-head">
            <span className="mi-lead">
              <GlassAvatar ring={false} size={32} />
            </span>
            <span className="acct-text">
              <span className="acct-name" data-private="">
                {name}
              </span>
            </span>
          </DropdownMenuLabel>
        </DropdownMenuGroup>
        <DropdownMenuSeparator className="glass-sep" />
        <DropdownMenuGroup className="py-1">
          <Row
            icon={<IconUserCircle className={icon} />}
            label={"个人资料"}
            onClick={() => {
              setMenuOpen(false);
              if (sidebar?.isMobile) sidebar.setOpenMobile(false);
              onNavigate?.();
              openAccountDialog("profile");
            }}
            onPrefetch={() => preloadAccountDialog("profile")}
          />
          <Row
            icon={<IconSettings className={icon} />}
            label={"设置"}
            onClick={() => go("/settings")}
            onPrefetch={() => {
              void router
                .preloadRoute({ to: "/settings" })
                .catch(() => undefined);
              void import("@/components/settings/settings-sidebar").catch(
                () => undefined,
              );
            }}
          />
          {!simpleMode ? (
            <Row
              icon={<IconListCheck className={icon} />}
              label={"任务中心"}
              onClick={() => {
                setMenuOpen(false);
                if (sidebar?.isMobile) sidebar.setOpenMobile(false);
                onNavigate?.();
                openTaskCenter();
              }}
            />
          ) : null}
          {!simpleMode ? (
            <Row
              icon={<IconAlarm className={icon} />}
              label={"定时任务"}
              onClick={() => go("/settings/schedules")}
              onPrefetch={() =>
                void router
                  .preloadRoute({ to: "/settings/schedules" })
                  .catch(() => undefined)
              }
            />
          ) : null}
          {!simpleMode || pending > 0 ? (
            <Row
              hint={pending > 0 ? `${pending} 项` : undefined}
              icon={<IconInbox className={icon} />}
              label={"待处理"}
              onClick={() => go("/approvals")}
              onPrefetch={() =>
                void router
                  .preloadRoute({ to: "/approvals" })
                  .catch(() => undefined)
              }
            />
          ) : null}
        </DropdownMenuGroup>
        <DropdownMenuSeparator className="glass-sep" />
        <DropdownMenuGroup className="py-1">
          {/* 扫码绑定手机：直接弹出二维码（网页和 PC 客户端里都一样，DESIGN.md §33）。 */}
          <Row
            icon={<IconQrcode className={icon} />}
            label={"绑定手机"}
            onClick={() => {
              setMenuOpen(false);
              if (sidebar?.isMobile) sidebar.setOpenMobile(false);
              onNavigate?.();
              openAccountDialog("pair-phone");
            }}
            onPrefetch={() => preloadAccountDialog("pair-phone")}
          />
        </DropdownMenuGroup>
        <DropdownMenuSeparator className="glass-sep" />
        <DropdownMenuGroup className="py-1">
          <DropdownMenuItem
            className="glass-mi"
            closeOnClick={false}
            data-testid="account-simple-mode-row"
            onClick={() => toggleSimpleMode()}
          >
            <span className="mi-lead">
              <IconLayoutSidebar className={icon} />
            </span>
            <span className="t-line min-w-0 flex-1">{"精简模式"}</span>
            <Switch
              aria-label={"精简模式"}
              checked={simpleMode}
              data-testid="account-simple-mode-switch"
              onCheckedChange={(checked) => setSimpleMode(checked)}
              onClick={(event) => event.stopPropagation()}
              onKeyDown={(event) => event.stopPropagation()}
              size="sm"
            />
          </DropdownMenuItem>
          <DropdownMenuItem
            className="glass-mi"
            closeOnClick={false}
            data-testid="account-mode-row"
            onClick={() => setMode(nextAppearanceMode(mode))}
          >
            <span className="mi-lead">
              {mode === "system" ? (
                <IconDeviceDesktop className={icon} />
              ) : mode === "light" ? (
                <IconSun className={icon} />
              ) : (
                <IconMoon className={icon} />
              )}
            </span>
            <span className="t-line min-w-0 flex-1">{"外观"}</span>
            <fieldset
              aria-label={"外观模式"}
              className="sg-segmented m-0 border-0 p-0.5"
              data-surface="inset"
              onClick={(event) => event.stopPropagation()}
              onKeyDown={(event) => event.stopPropagation()}
            >
              {ACCOUNT_MODE_OPTIONS.map((opt) => (
                <button
                  aria-label={opt.label}
                  aria-pressed={mode === opt.value}
                  className="sg-segmented-item"
                  data-testid={`account-mode-${opt.value}`}
                  key={opt.value}
                  onClick={(event) => {
                    event.stopPropagation();
                    setMode(opt.value);
                  }}
                  style={{ height: 24, padding: "0 8px", fontSize: 12 }}
                  title={opt.label}
                  type="button"
                >
                  {opt.shortLabel}
                </button>
              ))}
            </fieldset>
          </DropdownMenuItem>
        </DropdownMenuGroup>
        <DropdownMenuSeparator className="glass-sep" />
        <DropdownMenuGroup className="py-1">
          <Row
            danger
            icon={<IconLogout className={icon} />}
            label={signOut.isPending ? "正在退出…" : "退出登录"}
            onClick={handleSignOut}
          />
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function Row({
  icon,
  label,
  hint,
  onClick,
  onPrefetch,
  danger,
}: {
  icon: ReactNode;
  label: string;
  hint?: string;
  onClick: () => void;
  onPrefetch?: () => void;
  danger?: boolean;
}) {
  return (
    <DropdownMenuItem
      className={cn("glass-mi", danger && "is-danger")}
      onClick={onClick}
      onFocus={onPrefetch}
      onPointerDown={onPrefetch}
      onPointerEnter={onPrefetch}
      variant={danger ? "destructive" : "default"}
    >
      <span className="mi-lead">{icon}</span>
      <span className="t-line min-w-0 flex-1">{label}</span>
      {hint ? <span className="glass-mi-hint">{hint}</span> : null}
    </DropdownMenuItem>
  );
}

/**
 * PC 桌面端运行环境小胶囊：仅当 `usePcLocal()` 报告 `deploymentKind` 时渲染，
 * 订阅下沉到此 memo 子组件，避免普通浏览器或主壳因本机状态更新而重渲。
 */
export const PcEnvironmentPill = memo(function PcEnvironmentPill({
  onNavigate,
}: {
  onNavigate?: () => void;
}) {
  const [pcLocal] = usePcLocal();
  const sidebar = useOptionalSidebar();
  if (!pcLocal?.deploymentKind) return null;
  const isLocal = pcLocal.deploymentKind === "local";
  const isSsh = pcLocal.deploymentKind === "cloud-ssh";
  const label = isLocal
    ? "本地模式"
    : pcLocal.profileName?.trim() || (isSsh ? "云端 VPS · SSH" : "云端 VPS");
  const dotClass = isLocal
    ? "bg-emerald-500"
    : isSsh &&
        pcLocal.sshTunnel?.state &&
        pcLocal.sshTunnel.state !== "connected"
      ? "bg-amber-500"
      : "bg-sky-500";
  return (
    <Link
      aria-label={`当前运行环境：${label}，点击查看或切换`}
      className="mb-1.5 flex w-full items-center gap-2 rounded-lg border border-border/60 bg-muted/40 px-2.5 py-1.5 text-muted-foreground text-xs transition-colors duration-150 hover:bg-muted/80 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      data-testid="pc-env-pill"
      onClick={() => {
        if (sidebar?.isMobile) sidebar.setOpenMobile(false);
        onNavigate?.();
      }}
      to="/settings/connection"
    >
      <span
        aria-hidden
        className={cn("size-1.5 shrink-0 rounded-full", dotClass)}
      />
      {isLocal ? (
        <IconDeviceDesktop aria-hidden className="size-3.5 shrink-0" />
      ) : isSsh ? (
        <IconShieldLock aria-hidden className="size-3.5 shrink-0" />
      ) : (
        <IconCloud aria-hidden className="size-3.5 shrink-0" />
      )}
      <span className="min-w-0 flex-1 truncate font-medium text-foreground/90">
        {label}
      </span>
      <IconChevronRight aria-hidden className="size-3.5 shrink-0 opacity-60" />
    </Link>
  );
});

/** 左栏与快速切换抽屉底部的账号停靠区。 */
export function AccountDock({
  anchorRef,
  menuSide = "top",
  onOpenChange,
  onAction,
}: {
  anchorRef?: RefObject<HTMLElement | null>;
  menuSide?: "top" | "right";
  onOpenChange?: (open: boolean) => void;
  onAction?: () => void;
}) {
  const dockRef = useRef<HTMLDivElement>(null);
  const resolvedAnchor = useMemo<AccountAnchor>(
    () => ({
      getBoundingClientRect() {
        const dock = dockRef.current;
        const xTarget = anchorRef?.current ?? dock;
        const yTarget = dock ?? anchorRef?.current;
        if (!xTarget || !yTarget) return new DOMRect();
        const xr = xTarget.getBoundingClientRect();
        const yr = yTarget.getBoundingClientRect();
        return new DOMRect(xr.left, yr.top, xr.width, yr.height);
      },
      get contextElement() {
        return dockRef.current ?? anchorRef?.current ?? undefined;
      },
    }),
    [anchorRef],
  );
  return (
    <div
      className="side-acct-dock"
      data-testid="sidebar-account-dock"
      ref={dockRef}
    >
      <PcEnvironmentPill onNavigate={onAction} />
      <AccountMenu
        anchorRef={resolvedAnchor}
        onMenuOpenChange={onOpenChange}
        onNavigate={onAction}
        side={menuSide}
      />
    </div>
  );
}

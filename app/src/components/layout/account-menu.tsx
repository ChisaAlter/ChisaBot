import {
  IconAlarm,
  IconAlertTriangle,
  IconCheck,
  IconChevronLeft,
  IconChevronRight,
  IconCloud,
  IconCompass,
  IconDeviceDesktop,
  IconDeviceMobile,
  IconDots,
  IconInbox,
  IconListCheck,
  IconLogout,
  IconMoon,
  IconQrcode,
  IconServer,
  IconSettings,
  IconShieldLock,
  IconSun,
  IconUserCircle,
} from "@tabler/icons-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useRouter } from "@tanstack/react-router";
import {
  type ComponentProps,
  type ReactNode,
  type RefObject,
  startTransition,
  useCallback,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { GlassAvatar } from "@/components/layout/glass-topbar";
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
import { type GlassTabItem, GlassTabs } from "@/components/ui/liquid-glass";
import { useOptionalSidebar } from "@/components/ui/sidebar";
import { toast } from "@/components/ui/toast";
import { useExternalConnection } from "@/hooks";
import { displayNameOf } from "@/lib/auth/keys";
import { signOutMutationOptions } from "@/lib/auth/mutations";
import { currentUserQueryOptions } from "@/lib/auth/queries";
import { resetEnvironmentClientState } from "@/lib/deployment/reset-environment-state";
import {
  type DeploymentKind,
  mergeWithLocalFallbackProfile,
  type ResolvedRuntimeMode,
  useRuntimeMode,
} from "@/lib/deployment/runtime-mode";
import {
  canCompact,
  desktopWindow,
  triggerCompactToggle,
} from "@/lib/desktop-window";
import { useT } from "@/lib/i18n";
import {
  type PcEnvironmentProfile,
  pcBridge,
  pcBridgeKeys,
  pcProfilesQueryOptions,
  usePcLocal,
} from "@/lib/pc-bridge";
import { usePendingActionCount } from "@/lib/pending-actions";
import { PROTO_PREVIEW } from "@/lib/proto-preview";
import type { AppearanceMode } from "@/lib/theme";
import { cn } from "@/lib/utils";
import { openAccountDialog, preloadAccountDialog } from "./account-dialogs";
import { preloadSidebarForTarget } from "./sidebar-preload";

function accountModeTabItems(
  t: ReturnType<typeof useT>,
): readonly GlassTabItem<AppearanceMode>[] {
  const options: readonly {
    value: AppearanceMode;
    shortLabel: string;
    label: string;
  }[] = [
    {
      value: "system",
      shortLabel: t("account.mode.systemShort"),
      label: t("account.mode.system"),
    },
    {
      value: "light",
      shortLabel: t("account.mode.light"),
      label: t("account.mode.light"),
    },
    {
      value: "dark",
      shortLabel: t("account.mode.dark"),
      label: t("account.mode.dark"),
    },
  ];
  return options.map((opt) => ({
    value: opt.value,
    label: opt.shortLabel,
    ariaLabel: opt.label,
    title: opt.label,
    testId: `account-mode-${opt.value}`,
  }));
}

const MINI_TIP_TOP_MIN = 48;
const MINI_TIP_BOTTOM_PAD = 12;
const MINI_TIP_HALF_H = 14;
const MINI_TIP_GAP = 10;

export type MiniTipState = {
  text: string;
  left: number;
  top: number;
};

/** 计算 58px 水晶微轨右侧弹出黑胶囊的视口坐标（顶部避让 48px 顶栏，底部留 12px 边距）。 */
export function computeMiniTipPos(rect: DOMRect): {
  left: number;
  top: number;
} {
  const rawTop = rect.top + rect.height / 2;
  const vh = typeof window !== "undefined" ? window.innerHeight : 900;
  const minTop = MINI_TIP_TOP_MIN + MINI_TIP_HALF_H;
  const maxTop = Math.max(minTop, vh - MINI_TIP_BOTTOM_PAD - MINI_TIP_HALF_H);
  return {
    left: Math.round(rect.right + MINI_TIP_GAP),
    top: Math.round(Math.max(minTop, Math.min(maxTop, rawTop))),
  };
}

/** 微轨 Fixed Portal 提示黑胶囊：脱离滚动容器裁切，且始终被钳位在安全视口高度内。 */
export function MiniTipPortal({ tip }: { tip: MiniTipState | null }) {
  if (!tip || typeof document === "undefined") return null;
  return createPortal(
    <div
      aria-hidden="true"
      className="mini-tip mini-tip-fixed"
      data-private=""
      data-testid="mini-rail-tip"
      style={{ left: tip.left, top: tip.top }}
    >
      {tip.text}
    </div>,
    document.body,
  );
}

function preloadSettingsRoute(
  router: ReturnType<typeof useRouter>,
  to: "/settings" | "/settings/connection" | "/settings/schedules",
) {
  void router.preloadRoute({ to }).catch(() => undefined);
  preloadSidebarForTarget(to);
}

function nextAppearanceMode(mode: AppearanceMode): AppearanceMode {
  if (mode === "system") return "light";
  if (mode === "light") return "dark";
  return "system";
}

type AccountAnchor = ComponentProps<typeof DropdownMenuContent>["anchor"];

/**
 * 账号入口：左栏底部停靠区（展开整卡底边或收起浮岛快速切换底边），点击弹出账号菜单。
 *
 * 菜单只放「我」的高频入口（DESIGN.md §57 导航收敛）：个人资料 · 设置 · 任务中心 · 定时任务 · 待处理（审批角标）‖ 绑定手机 ‖ 外观 ‖ 退出登录。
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
  const t = useT();
  const { data: user } = useQuery(currentUserQueryOptions());
  const { mode, setMode } = useTheme();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const router = useRouter();
  const sidebar = useOptionalSidebar();
  const signOut = useMutation(signOutMutationOptions(queryClient));
  const pending = usePendingActionCount();
  const runtimeMode = useRuntimeMode();
  const bridge = pcBridge();
  const desktop = desktopWindow();
  const [pcLocal] = usePcLocal();
  const [open, setOpen] = useState(false);
  const [menuView, setMenuView] = useState<"main" | "env">("main");
  const [switchingEnvId, setSwitchingEnvId] = useState<string | null>(null);
  const resolvedSide = side ?? (compact ? "right" : "top");

  const canQuickSwitchEnv = Boolean(bridge?.switchProfile);
  const profilesQuery = useQuery({
    ...pcProfilesQueryOptions(bridge, pcLocal?.activeProfileId ?? ""),
    enabled: open && menuView === "env" && Boolean(bridge?.listProfiles),
  });
  const envProfiles = useMemo(() => {
    const raw = profilesQuery.data?.profiles ?? [];
    const kind: DeploymentKind | undefined =
      pcLocal?.deploymentKind ??
      (runtimeMode.kind === "local" ||
      runtimeMode.kind === "cloud-https" ||
      runtimeMode.kind === "cloud-ssh"
        ? runtimeMode.kind
        : undefined);
    return mergeWithLocalFallbackProfile(raw, kind, canQuickSwitchEnv);
  }, [
    profilesQuery.data?.profiles,
    pcLocal?.deploymentKind,
    runtimeMode.kind,
    canQuickSwitchEnv,
  ]);
  const activeProfileId =
    profilesQuery.data?.activeProfileId || pcLocal?.activeProfileId || "";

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
        setMenuView("main");
        // 菜单打开时只预取最高频的设置主入口与设置左栏；其余菜单项在悬停/聚焦/按压时按需预取，
        // 避免一开头像菜单就并发拉起审批/定时任务/弹窗等十余个无关分包拖垮主线程与连接池。
        preloadSettingsRoute(router, "/settings");
      } else {
        setMenuView("main");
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
    startTransition(() => {
      void navigate({ to });
    });
  };

  const handleSignOut = async () => {
    if (PROTO_PREVIEW) {
      // 沙箱和线上共用一个登录会话：真的退出会把线上也退掉。
      setMenuOpen(false);
      toast.info(t("account.protoSignOutDisabled"));
      return;
    }
    try {
      await signOut.mutateAsync();
      await navigate({ to: "/sign" });
    } catch {
      toast.error(t("account.signOutFailed"));
    }
  };

  const handleSwitchEnvProfile = async (profile: PcEnvironmentProfile) => {
    if (!bridge?.switchProfile || switchingEnvId) return;
    setSwitchingEnvId(profile.id);
    try {
      const result = await bridge.switchProfile(profile.id);
      if (!result.ok) {
        toast.error(result.error || t("account.switchEnvFailed"));
        return;
      }
      resetEnvironmentClientState(queryClient);
      toast.success(t("account.switchingTo", { name: profile.name }));
      setMenuOpen(false);
      if (sidebar?.isMobile) sidebar.setOpenMobile(false);
      onNavigate?.();
      await queryClient.invalidateQueries({
        queryKey: pcBridgeKeys.profilesAll(),
      });
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : t("account.switchEnvFailed"),
      );
    } finally {
      setSwitchingEnvId(null);
    }
  };

  // 只显示头像 + 名称；桌面端额外展示静默单行环境微标，版本号与升级入口统一收束在「设置 → 版本与更新」。
  const name = displayNameOf(user);
  const icon = "size-[var(--icon-md)] shrink-0";
  const [compactTip, setCompactTip] = useState<MiniTipState | null>(null);
  const compactTipText = name
    ? t("account.settingsAndAccount", { name })
    : t("account.accountAndSettings");

  const showCompactTip = (el: HTMLElement) => {
    if (open) return;
    const pos = computeMiniTipPos(el.getBoundingClientRect());
    setCompactTip({ text: compactTipText, ...pos });
  };
  const hideCompactTip = () => setCompactTip(null);

  const hasVisibleTriggerLabel =
    Boolean(name) || Boolean(runtimeMode.visible && runtimeMode.tinyLabel);
  const trigger = compact ? (
    <button
      aria-label={t("account.accountAndSettings")}
      className="mini-acct-btn acct-mini"
      onBlur={hideCompactTip}
      onClick={hideCompactTip}
      onFocus={(event) => showCompactTip(event.currentTarget)}
      onPointerEnter={(event) => showCompactTip(event.currentTarget)}
      onPointerLeave={hideCompactTip}
      type="button"
    />
  ) : (
    <button
      aria-label={
        hasVisibleTriggerLabel ? undefined : t("account.accountAndSettings")
      }
      className="acct-row"
      type="button"
    />
  );
  const triggerBody = compact ? (
    <>
      <GlassAvatar ring={false} size={28} />
      {pending > 0 ? <span aria-hidden className="glass-avatar-dot" /> : null}
    </>
  ) : (
    <>
      <span className="acct-ava">
        <GlassAvatar ring={false} size={24} />
        {pending > 0 ? <span aria-hidden className="glass-avatar-dot" /> : null}
      </span>
      <span className="acct-text">
        <span className="acct-name" data-private="">
          {name}
        </span>
        {runtimeMode.visible ? <AccountEnvSub mode={runtimeMode} /> : null}
      </span>
      <IconDots aria-hidden className="acct-more-ico size-[15px] shrink-0" />
    </>
  );

  return (
    <DropdownMenu
      // 非模态（jank P1-6）：不铺全屏遮罩，打开 / 关闭不为它量整页布局。
      modal={false}
      onOpenChange={(next) => {
        if (next) hideCompactTip();
        setMenuOpen(next);
      }}
      open={open}
    >
      <DropdownMenuTrigger render={trigger}>{triggerBody}</DropdownMenuTrigger>
      {compact ? <MiniTipPortal tip={open ? null : compactTip} /> : null}
      <DropdownMenuContent
        align={resolvedSide === "right" ? "end" : "start"}
        alignOffset={0}
        anchor={anchorRef}
        className={cn(
          "glass-pop acct-pop acct-popover lg-surface",
          leaving && "is-leaving",
          resolvedSide === "right" ? "w-[236px]" : "w-[230px]",
        )}
        collisionPadding={
          resolvedSide === "right"
            ? { top: 56, bottom: 16, left: 16, right: 16 }
            : undefined
        }
        side={resolvedSide}
        sideOffset={8}
      >
        {menuView === "env" ? (
          <>
            <div className="acct-env-subhead">
              <button
                aria-label={t("account.backToMenu")}
                className="acct-env-back"
                data-testid="account-env-back"
                onClick={() => setMenuView("main")}
                type="button"
              >
                <IconChevronLeft aria-hidden className="size-3.5" />
              </button>
              <span className="acct-env-subhead-title">
                {t("account.runtimeEnv")}
              </span>
            </div>
            <DropdownMenuSeparator className="glass-sep" />
            <DropdownMenuGroup className="py-1">
              {envProfiles.map((profile) => {
                const isActive =
                  profile.isActive ||
                  (activeProfileId !== "" && profile.id === activeProfileId);
                const switching = switchingEnvId === profile.id;
                const kindLabel =
                  profile.kind === "local"
                    ? t("account.env.local")
                    : profile.kind === "cloud-ssh"
                      ? "SSH"
                      : t("account.env.cloud");
                return (
                  <DropdownMenuItem
                    className="glass-mi"
                    closeOnClick={false}
                    data-testid={`account-env-option-${profile.id}`}
                    disabled={switchingEnvId !== null}
                    key={profile.id}
                    onClick={() => {
                      if (isActive) {
                        setMenuOpen(false);
                        return;
                      }
                      void handleSwitchEnvProfile(profile);
                    }}
                  >
                    <span className="mi-lead">
                      <ProfileIcon className={icon} kind={profile.kind} />
                    </span>
                    <span className="t-line min-w-0 flex-1" data-private="">
                      {profile.name}
                    </span>
                    <span className="acct-env-opt-hint">
                      {switching ? (
                        t("account.switching")
                      ) : isActive ? (
                        <IconCheck
                          aria-label={t("account.currentEnv")}
                          className="acct-env-check size-3.5"
                        />
                      ) : (
                        kindLabel
                      )}
                    </span>
                  </DropdownMenuItem>
                );
              })}
            </DropdownMenuGroup>
            <DropdownMenuSeparator className="glass-sep" />
            <DropdownMenuGroup className="py-1">
              <Row
                hint={<IconChevronRight aria-hidden className="size-3" />}
                icon={<IconSettings className={icon} />}
                label={t("account.manageEnv")}
                onClick={() => go("/settings/connection")}
                onPrefetch={() =>
                  preloadSettingsRoute(router, "/settings/connection")
                }
              />
            </DropdownMenuGroup>
          </>
        ) : (
          <>
            <DropdownMenuGroup>
              <DropdownMenuLabel className="acct-pop-head">
                <span className="mi-lead">
                  <GlassAvatar ring={false} size={32} />
                </span>
                <span className="acct-text">
                  <span className="acct-name" data-private="">
                    {name}
                  </span>
                  {runtimeMode.visible ? (
                    <AccountEnvSub mode={runtimeMode} />
                  ) : null}
                </span>
              </DropdownMenuLabel>
            </DropdownMenuGroup>
            <DropdownMenuSeparator className="glass-sep" />
            <DropdownMenuGroup className="py-1">
              <Row
                icon={<IconUserCircle className={icon} />}
                label={t("account.profile")}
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
                label={t("account.settings")}
                onClick={() => go("/settings")}
                onPrefetch={() => preloadSettingsRoute(router, "/settings")}
              />
              <Row
                icon={<IconListCheck className={icon} />}
                label={t("account.taskCenter")}
                onClick={() => go("/tasks")}
                onPrefetch={() =>
                  void router
                    .preloadRoute({ to: "/tasks" })
                    .catch(() => undefined)
                }
              />
              <Row
                icon={<IconAlarm className={icon} />}
                label={t("account.schedules")}
                onClick={() => go("/settings/schedules")}
                onPrefetch={() =>
                  preloadSettingsRoute(router, "/settings/schedules")
                }
              />
              {desktop?.platform === "darwin" &&
              canCompact(desktop) &&
              !sidebar?.isMobile ? (
                <Row
                  hint="⌘⇧M"
                  icon={<IconDeviceMobile className={icon} />}
                  label={t("account.compactWindow")}
                  onClick={() => triggerCompactToggle(desktop)}
                />
              ) : null}
              <Row
                hint={
                  pending > 0
                    ? t("account.pendingCount", { count: pending })
                    : undefined
                }
                icon={<IconInbox className={icon} />}
                label={t("account.pending")}
                onClick={() => go("/approvals")}
                onPrefetch={() =>
                  void router
                    .preloadRoute({ to: "/approvals" })
                    .catch(() => undefined)
                }
              />
              <Row
                icon={<IconCompass className={icon} />}
                label={t("account.setupWizard")}
                onClick={() => go("/onboarding")}
                onPrefetch={() =>
                  void router
                    .preloadRoute({ to: "/onboarding" })
                    .catch(() => undefined)
                }
              />
            </DropdownMenuGroup>
            <DropdownMenuSeparator className="glass-sep" />
            <DropdownMenuGroup className="py-1">
              {/* 扫码绑定手机：直接弹出二维码（网页和 PC 客户端里都一样，DESIGN.md §33）。 */}
              <Row
                icon={<IconQrcode className={icon} />}
                label={t("account.pairPhone")}
                onClick={() => {
                  setMenuOpen(false);
                  if (sidebar?.isMobile) sidebar.setOpenMobile(false);
                  onNavigate?.();
                  openAccountDialog("pair-phone");
                }}
                onPrefetch={() => preloadAccountDialog("pair-phone")}
              />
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
                <span className="t-line min-w-0 flex-1">
                  {t("account.appearance")}
                </span>
                {/* biome-ignore lint/a11y/noStaticElementInteractions: 容器仅阻止冒泡到外层菜单项，交互控件在内部 GlassTabs */}
                <div
                  onClick={(event) => event.stopPropagation()}
                  onKeyDown={(event) => event.stopPropagation()}
                >
                  <GlassTabs
                    ariaLabel={t("account.appearanceMode")}
                    className="acct-mode-tabs"
                    items={accountModeTabItems(t)}
                    onValueChange={setMode}
                    tabClassName="acct-mode-tab"
                    value={mode}
                  />
                </div>
              </DropdownMenuItem>
            </DropdownMenuGroup>
            {runtimeMode.visible ? (
              <>
                <DropdownMenuSeparator className="glass-sep" />
                <DropdownMenuGroup className="py-1">
                  <DropdownMenuItem
                    className="glass-mi"
                    closeOnClick={!canQuickSwitchEnv}
                    data-testid="account-runtime-env-trigger"
                    onClick={() => {
                      if (canQuickSwitchEnv) {
                        setMenuView("env");
                      } else {
                        go("/settings/connection");
                      }
                    }}
                    onFocus={() =>
                      preloadSettingsRoute(router, "/settings/connection")
                    }
                    onPointerDown={() =>
                      preloadSettingsRoute(router, "/settings/connection")
                    }
                    onPointerEnter={() =>
                      preloadSettingsRoute(router, "/settings/connection")
                    }
                  >
                    <span className="mi-lead">
                      <IconServer className={icon} />
                    </span>
                    <span className="t-line min-w-0 flex-1">
                      {t("account.runtimeEnv")}
                    </span>
                    <span
                      className={cn(
                        "acct-env-trigger-hint",
                        runtimeMode.isMismatch && "is-warn",
                      )}
                      data-private=""
                    >
                      <span className="acct-env-trigger-label">
                        {runtimeMode.isMismatch
                          ? t("account.envMismatch")
                          : runtimeMode.tinyLabel}
                      </span>
                      <IconChevronRight
                        aria-hidden
                        className="size-3 shrink-0"
                      />
                    </span>
                  </DropdownMenuItem>
                </DropdownMenuGroup>
              </>
            ) : null}
            <DropdownMenuSeparator className="glass-sep" />
            <DropdownMenuGroup className="py-1">
              <Row
                danger
                icon={<IconLogout className={icon} />}
                label={
                  signOut.isPending
                    ? t("account.signingOut")
                    : t("account.signOut")
                }
                onClick={handleSignOut}
              />
            </DropdownMenuGroup>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function AccountEnvSub({ mode }: { mode: ResolvedRuntimeMode }) {
  const toneClass =
    mode.kind === "local"
      ? "is-local"
      : mode.kind === "mismatch"
        ? "is-mismatch"
        : "is-cloud";
  return (
    <span
      className={cn("acct-env-sub", toneClass)}
      data-runtime-mode={mode.kind}
      data-testid="account-env-sub"
    >
      {mode.kind === "mismatch" ? (
        <IconAlertTriangle
          aria-hidden="true"
          className="acct-env-sub-ico"
          stroke={2}
        />
      ) : mode.kind === "cloud-ssh" ? (
        <IconShieldLock
          aria-hidden="true"
          className="acct-env-sub-ico"
          stroke={1.9}
        />
      ) : (
        <span aria-hidden="true" className="acct-env-sub-dot" />
      )}
      <span className="acct-env-sub-text" data-private="">
        {mode.tinyLabel}
      </span>
    </span>
  );
}

function ProfileIcon({
  kind,
  className,
}: {
  kind: DeploymentKind;
  className?: string;
}) {
  if (kind === "local") return <IconDeviceDesktop className={className} />;
  if (kind === "cloud-ssh") return <IconShieldLock className={className} />;
  return <IconCloud className={className} />;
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
  hint?: ReactNode;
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

/** 左栏底部的纯净单行账号停靠区（移除环境模式胶囊行，连接管理保留于设置页）。 */
export function AccountDock({
  anchorRef,
  shortcuts = false,
  menuSide = "top",
  onOpenChange,
  onAction,
}: {
  anchorRef?: RefObject<HTMLElement | null>;
  shortcuts?: boolean;
  menuSide?: "top" | "right";
  onOpenChange?: (open: boolean) => void;
  onAction?: () => void;
}) {
  const t = useT();
  const router = useRouter();
  const dockRef = useRef<HTMLDivElement>(null);
  const prefetchTasks = () => {
    void router.preloadRoute({ to: "/tasks" }).catch(() => undefined);
  };
  const prefetchSettings = () => preloadSettingsRoute(router, "/settings");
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
      <AccountMenu
        anchorRef={resolvedAnchor}
        onMenuOpenChange={onOpenChange}
        onNavigate={onAction}
        side={menuSide}
      />
      {shortcuts ? (
        <>
          <Link
            activeProps={{ "aria-current": "page" }}
            aria-label={t("account.tasks")}
            className="chat-shortcut"
            onFocus={prefetchTasks}
            onPointerDown={prefetchTasks}
            onPointerEnter={prefetchTasks}
            title={t("account.tasks")}
            to="/tasks"
          >
            <IconListCheck aria-hidden size={17} stroke={1.8} />
          </Link>
          <Link
            activeProps={{ "aria-current": "page" }}
            aria-label={t("account.settings")}
            className="chat-shortcut"
            onFocus={prefetchSettings}
            onPointerDown={prefetchSettings}
            onPointerEnter={prefetchSettings}
            title={t("account.settings")}
            to="/settings"
          >
            <IconSettings aria-hidden size={17} stroke={1.8} />
          </Link>
        </>
      ) : null}
    </div>
  );
}

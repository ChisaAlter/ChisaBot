import { IconAlertTriangle, IconChevronRight } from "@tabler/icons-react";
import { useNavigate } from "@tanstack/react-router";
import { memo } from "react";
import { useCloseMobileDrawer } from "@/components/ui/sidebar";
import { useRuntimeMode } from "@/lib/deployment/runtime-mode";
import { useT } from "@/lib/i18n";
import { cn } from "@/lib/utils";

/**
 * 顶栏运行模式告警胶囊（方案 A · 仅异常显示）：
 * - 正常本地 / 云端运行态不占顶栏常驻空间（零噪点），低频环境切换已收口至底栏账号菜单与「设置 → 运行环境」；
 * - 仅在桌面壳与服务端模式冲突（`mismatch`）时主动浮现克制暖色告警胶囊，严格 no-drag，点击直达核查。
 */
export const TopBarRuntimeModeBadge = memo(function TopBarRuntimeModeBadge({
  compact = false,
  className,
}: {
  compact?: boolean;
  className?: string;
}) {
  const t = useT();
  const mode = useRuntimeMode();
  const navigate = useNavigate();
  const closeDrawer = useCloseMobileDrawer();

  if (!mode.visible || !mode.isMismatch) return null;

  return (
    <button
      aria-label={t("runtime.mismatchAria", { label: mode.fullLabel })}
      className={cn(
        "runtime-mode-pill is-mismatch",
        compact && "is-compact",
        className,
      )}
      data-runtime-mode={mode.kind}
      data-testid="topbar-runtime-mode"
      onClick={() => {
        closeDrawer();
        void navigate({ to: "/settings/connection" });
      }}
      title={t("runtime.tooltip", { tooltip: mode.tooltip })}
      type="button"
    >
      <IconAlertTriangle
        aria-hidden="true"
        className="runtime-mode-pill-ico"
        stroke={2}
      />
      <span className="runtime-mode-pill-label">{mode.shortLabel}</span>
    </button>
  );
});

/**
 * 侧边栏底部（账号停靠区上方）异常提醒条（方案 A · 仅异常显示）：
 * - 正常态不再常驻抢占侧栏底部黄金位，静默微标与环境快切已融入下方账号入口及弹出菜单；
 * - 仅在 `mismatch` 冲突异常时浮现克制暖色单行提醒，一键直达核查。
 */
export const SidebarRuntimeModeBar = memo(function SidebarRuntimeModeBar({
  className,
}: {
  className?: string;
}) {
  const t = useT();
  const mode = useRuntimeMode();
  const navigate = useNavigate();
  const closeDrawer = useCloseMobileDrawer();

  if (!mode.visible || !mode.isMismatch) return null;

  return (
    <div className={cn("side-env-wrap", className)}>
      <button
        aria-label={t("runtime.mismatchAria", { label: mode.sidebarLabel })}
        className="side-env-bar is-mismatch"
        data-runtime-mode={mode.kind}
        data-testid="sidebar-runtime-mode"
        onClick={() => {
          closeDrawer();
          void navigate({ to: "/settings/connection" });
        }}
        title={t("runtime.tooltip", { tooltip: mode.tooltip })}
        type="button"
      >
        <span aria-hidden="true" className="side-env-lead">
          <IconAlertTriangle
            aria-hidden="true"
            className="side-env-ico"
            stroke={1.95}
          />
        </span>
        <span className="side-env-text" data-private="">
          {mode.sidebarLabel}
        </span>
        <span className="side-env-action">
          <span className="side-env-action-label">{t("runtime.review")}</span>
          <IconChevronRight
            aria-hidden="true"
            className="side-env-chevron"
            stroke={1.8}
          />
        </span>
      </button>
    </div>
  );
});

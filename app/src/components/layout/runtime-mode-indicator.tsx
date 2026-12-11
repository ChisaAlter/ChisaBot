import {
  IconAlertTriangle,
  IconChevronRight,
  IconCloud,
  IconDeviceDesktop,
  IconShieldLock,
} from "@tabler/icons-react";
import { useNavigate } from "@tanstack/react-router";
import { memo } from "react";
import { useCloseMobileDrawer } from "@/components/ui/sidebar";
import {
  type RuntimeModeKind,
  useRuntimeMode,
} from "@/lib/deployment/runtime-mode";
import { cn } from "@/lib/utils";

function ModeIcon({
  kind,
  className,
}: {
  kind: RuntimeModeKind;
  className?: string;
}) {
  if (kind === "local") {
    return <IconDeviceDesktop aria-hidden="true" className={className} />;
  }
  if (kind === "mismatch") {
    return <IconAlertTriangle aria-hidden="true" className={className} />;
  }
  if (kind === "cloud-ssh") {
    return <IconShieldLock aria-hidden="true" className={className} />;
  }
  return <IconCloud aria-hidden="true" className={className} />;
}

/**
 * 顶栏常驻运行模式药丸（宽屏与竖屏小窗均可见）：
 * - 本地模式：青绿色「本地」+ 设备图标；
 * - 云端模式：中性/蓝色「云端」+ 云朵/隧道图标；
 * - 状态冲突：琥珀警告态「模式异常」；
 * - 本身作为 button 严格 no-drag，不扩大顶栏拖拽死区，点击直达「设置 → 运行模式与云端」。
 */
export const TopBarRuntimeModeBadge = memo(function TopBarRuntimeModeBadge({
  compact = false,
  className,
}: {
  compact?: boolean;
  className?: string;
}) {
  const mode = useRuntimeMode();
  const navigate = useNavigate();
  const closeDrawer = useCloseMobileDrawer();

  if (!mode.visible) return null;

  const toneClass =
    mode.kind === "local"
      ? "is-local"
      : mode.kind === "mismatch"
        ? "is-mismatch"
        : "is-cloud";

  return (
    <button
      aria-label={`${mode.fullLabel}，点击前往运行模式与云端设置`}
      className={cn(
        "runtime-mode-pill",
        toneClass,
        compact && "is-compact",
        className,
      )}
      data-runtime-mode={mode.kind}
      data-testid="topbar-runtime-mode"
      onClick={() => {
        closeDrawer();
        void navigate({ to: "/settings/connection" });
      }}
      title={`${mode.tooltip}（点击管理或切换运行模式）`}
      type="button"
    >
      <ModeIcon className="runtime-mode-pill-ico" kind={mode.kind} />
      <span className="runtime-mode-pill-label">{mode.shortLabel}</span>
    </button>
  );
});

/**
 * 侧边栏底部（账号停靠区上方）简洁运行环境状态条：
 * 在宽屏展开与竖屏抽屉展开态均可一眼确认当前是「本地模式」还是具体云端地址，并一键直达切换。
 */
export const SidebarRuntimeModeBar = memo(function SidebarRuntimeModeBar({
  className,
}: {
  className?: string;
}) {
  const mode = useRuntimeMode();
  const navigate = useNavigate();
  const closeDrawer = useCloseMobileDrawer();

  if (!mode.visible) return null;

  const toneClass =
    mode.kind === "local"
      ? "is-local"
      : mode.kind === "mismatch"
        ? "is-mismatch"
        : "is-cloud";

  return (
    <div className={cn("side-env-wrap", className)}>
      <button
        aria-label={`${mode.sidebarLabel}，点击切换运行模式`}
        className={cn("side-env-bar", toneClass)}
        data-runtime-mode={mode.kind}
        data-testid="sidebar-runtime-mode"
        onClick={() => {
          closeDrawer();
          void navigate({ to: "/settings/connection" });
        }}
        title={`${mode.tooltip}（点击管理或切换运行模式）`}
        type="button"
      >
        <span className="side-env-lead">
          <ModeIcon className="side-env-ico" kind={mode.kind} />
          <span aria-hidden="true" className="side-env-dot" />
        </span>
        <span className="side-env-text" data-private="">
          {mode.sidebarLabel}
        </span>
        <span className="side-env-action">
          <span>{mode.isMismatch ? "核查" : "切换"}</span>
          <IconChevronRight aria-hidden="true" className="size-3" />
        </span>
      </button>
    </div>
  );
});

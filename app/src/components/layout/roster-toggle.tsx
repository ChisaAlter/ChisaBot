import { IconLayoutSidebar } from "@tabler/icons-react";
import { useLayoutEffect, useRef } from "react";
import { useOptionalSidebar } from "@/components/ui/sidebar";
import { isPhone } from "@/lib/device";
import { useT } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import { rosterIdForScope, type ShellScope } from "./roster-scope";
import { ToggleTip } from "./toggle-tip";

const MOD_LABEL = /Mac|iPhone|iPad|iPod/.test(navigator.userAgent)
  ? "⌘B"
  : "Ctrl+B";

/**
 * 键盘触发时，在旧按钮卸载后把焦点交给另一侧的开关。
 */
let focusRequested = false;

/**
 * 左栏开关。桌面聊天收起整列后，开关移到会话标题前。手机用抽屉上的关闭键。
 */
export function RosterToggle({
  scope,
  className,
}: {
  scope: ShellScope;
  className?: string;
}) {
  const t = useT();
  const sidebar = useOptionalSidebar();
  const ref = useRef<HTMLButtonElement>(null);
  const open = sidebar?.open;
  // open 变了（切换刚发生）就重跑一次，看要不要接焦点。
  // biome-ignore lint/correctness/useExhaustiveDependencies: open 是有意的重跑触发，focusRequested 是模块级标志不用列
  useLayoutEffect(() => {
    const el = ref.current;
    if (!focusRequested || !el?.isConnected) return;
    if (el.closest('[hidden],[inert],[aria-hidden="true"]')) return;
    focusRequested = false;
    el.focus();
  }, [open]);
  const phone = isPhone();
  if (!sidebar || (sidebar.isMobile && phone)) return null;
  const drawer = sidebar.isMobile;
  const expanded = drawer ? true : open;
  const what =
    scope === "app"
      ? t("sidebar.botList")
      : scope === "settings"
        ? t("sidebar.settingsSections")
        : t("sidebar.adminNav");
  const label = expanded
    ? t("sidebar.collapse", { what })
    : t("sidebar.expand", { what });
  return (
    <ToggleTip keys={MOD_LABEL} label={label} side="bottom">
      <button
        aria-controls={rosterIdForScope(scope)}
        aria-expanded={expanded}
        aria-label={label}
        className={cn("glass-ghost-btn glass-roster-toggle", className)}
        onClick={(event) => {
          if (event.detail === 0) {
            focusRequested = true;
          }
          sidebar.toggleSidebar();
          // 没有开关接手（例如切换没有发生）就作废，免得之后 Ctrl+B 切换时抢焦点。
          setTimeout(() => {
            focusRequested = false;
          }, 0);
        }}
        ref={ref}
        type="button"
      >
        <IconLayoutSidebar
          aria-hidden
          className="glass-ghost-btn-ico"
          stroke={1.8}
        />
      </button>
    </ToggleTip>
  );
}

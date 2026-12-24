import { memo } from "react";
import {
  canCompact,
  type DesktopWindowBridge,
  triggerCompactToggle,
  triggerMaximizeToggle,
} from "@/lib/desktop-window";
import { useT } from "@/lib/i18n";

export const COMPACT_KEYS =
  typeof navigator !== "undefined" && /Mac/.test(navigator.userAgent)
    ? "⌘⇧M"
    : "Ctrl+Shift+M";

/**
 * PC 无边框窗口右上角：透明无底无框窗口控制键，与顶栏和顶部灵动伙伴岛垂直居中对齐；关闭悬停 #e5484d 红底白字。
 * 宽屏与竖屏保持严格同构对称：Windows / Linux 始终渲染「切窗（PC 客户端支持时）+ 最小化 + 最大化/还原 + 关闭」，
 * macOS 系统红绿灯位于左上角，右侧仅保留「切窗」按钮（不支持小窗时整组不渲染）。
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
  const t = useT();
  const isMac = bridge.platform === "darwin";
  const showCompactBtn = canCompact(bridge);
  // macOS 的窗口控制是系统红绿灯；不支持小窗按钮时这一组整个不渲染。
  if (isMac && !showCompactBtn) return null;
  const compactLabel = compact
    ? t("window.compactToWide")
    : t("window.compactToNarrow");
  const compactKeys = isMac ? "⌘⇧M" : "Ctrl+Shift+M";
  const count = isMac ? 1 : showCompactBtn ? 4 : 3;
  return (
    // biome-ignore lint/a11y/useSemanticElements: 自绘 ARIA 控件（分段 / 分组 / 列表），样式与 roving-tabindex 键盘约定见 ui/segmented.tsx，原生元素换不了
    <div
      aria-label={t("window.group")}
      className="win-ctrls"
      data-count={count}
      data-surface="bare"
      role="group"
    >
      {showCompactBtn ? (
        <button
          aria-label={compactLabel}
          aria-pressed={compact}
          className="win-ctrl is-compact-toggle"
          data-testid="window-compact-toggle"
          onClick={() => triggerCompactToggle(bridge)}
          title={t("window.compactTitle", {
            label: compactLabel,
            keys: compactKeys,
          })}
          type="button"
        >
          {compact ? (
            // 切回宽屏窗口：一台横放的显示器（16×16 光学统一，strokeWidth 1.6）。
            <svg
              aria-hidden
              fill="none"
              height="16"
              stroke="currentColor"
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth="1.6"
              viewBox="0 0 14 14"
              width="16"
            >
              <rect height="8" rx="1.6" width="11" x="1.5" y="2" />
              <path d="M4.5 12h5" />
            </svg>
          ) : (
            // 切换竖屏小窗：一部竖放的手机（16×16 光学统一，strokeWidth 1.6）。
            <svg
              aria-hidden
              fill="none"
              height="16"
              stroke="currentColor"
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth="1.6"
              viewBox="0 0 14 14"
              width="16"
            >
              <rect height="10.5" rx="1.6" width="7" x="3.5" y="1.75" />
              <path d="M6 10h2" />
            </svg>
          )}
        </button>
      ) : null}
      {/* macOS：系统红绿灯在窗口左上角，这三个按钮不画。 */}
      {isMac ? null : (
        <>
          <button
            aria-label={t("window.minimize")}
            className="win-ctrl"
            onClick={() => bridge.minimize()}
            title={t("window.minimize")}
            type="button"
          >
            <svg
              aria-hidden
              fill="none"
              height="16"
              stroke="currentColor"
              strokeLinecap="round"
              strokeWidth="1.6"
              viewBox="0 0 14 14"
              width="16"
            >
              <path d="M2.5 7h9" />
            </svg>
          </button>
          <button
            aria-label={maximized ? t("window.restore") : t("window.maximize")}
            className="win-ctrl"
            onClick={() => triggerMaximizeToggle(bridge)}
            title={maximized ? t("window.restore") : t("window.maximize")}
            type="button"
          >
            {maximized ? (
              <svg
                aria-hidden
                fill="none"
                height="16"
                stroke="currentColor"
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth="1.6"
                viewBox="0 0 14 14"
                width="16"
              >
                <rect height="7.8" rx="1.4" width="7.8" x="2" y="4.2" />
                <path d="M4.6 2h5.6c1 0 1.8.8 1.8 1.8v5.6" />
              </svg>
            ) : (
              <svg
                aria-hidden
                fill="none"
                height="16"
                stroke="currentColor"
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth="1.6"
                viewBox="0 0 14 14"
                width="16"
              >
                <rect height="9.5" rx="1.8" width="9.5" x="2.25" y="2.25" />
              </svg>
            )}
          </button>
          <button
            aria-label={t("window.close")}
            className="win-ctrl is-close"
            onClick={() => bridge.close()}
            title={t("window.close")}
            type="button"
          >
            <svg
              aria-hidden
              fill="none"
              height="16"
              stroke="currentColor"
              strokeLinecap="round"
              strokeWidth="1.6"
              viewBox="0 0 14 14"
              width="16"
            >
              <path d="M3 3l8 8M11 3l-8 8" />
            </svg>
          </button>
        </>
      )}
    </div>
  );
});

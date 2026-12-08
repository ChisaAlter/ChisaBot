import { memo } from "react";
import {
  canCompact,
  type DesktopWindowBridge,
  triggerCompactToggle,
  triggerMaximizeToggle,
} from "@/lib/desktop-window";

export const COMPACT_KEYS =
  typeof navigator !== "undefined" && /Mac/.test(navigator.userAgent)
    ? "⌘⇧M"
    : "Ctrl+Shift+M";

/**
 * PC 无边框窗口右上角：透明无底无框窗口控制键，与 48px 顶栏和顶部灵动伙伴岛垂直居中对齐；关闭悬停 #e5484d 红底白字。
 * 最左边是「小窗模式 / 恢复窗口」（DESIGN.md §36，PC 客户端支持时才有）；
 * 竖屏方案 B（`portraitMinimal`）将「恢复宽屏 / 最大化」收纳进 `⋯` 玻璃菜单，此处仅保留「最小化 + 关闭」（macOS 原生红绿灯在左上角，整组不渲染）。
 */
export const WindowControls = memo(function WindowControls({
  bridge,
  maximized,
  compact = false,
  portraitMinimal = false,
}: {
  bridge: DesktopWindowBridge;
  maximized: boolean;
  compact?: boolean;
  portraitMinimal?: boolean;
}) {
  const compactLabel = compact ? "恢复窗口" : "小窗模式";
  const isMac = bridge.platform === "darwin";
  // macOS 的窗口控制是系统红绿灯；竖屏精简态或没有小窗按钮时这一组整个不渲染。
  if (isMac && (portraitMinimal || !canCompact(bridge))) return null;
  const showCompactBtn = !portraitMinimal && canCompact(bridge);
  const showMaximizeBtn = !portraitMinimal && !isMac;
  const count = isMac
    ? 1
    : (showCompactBtn ? 1 : 0) + (showMaximizeBtn ? 3 : 2);
  return (
    // biome-ignore lint/a11y/useSemanticElements: 自绘 ARIA 控件（分段 / 分组 / 列表），样式与 roving-tabindex 键盘约定见 ui/segmented.tsx，原生元素换不了
    <div
      aria-label={"窗口"}
      className="win-ctrls"
      data-count={count}
      data-portrait-minimal={portraitMinimal ? "true" : undefined}
      data-surface="bare"
      role="group"
    >
      {showCompactBtn ? (
        <button
          aria-label={compactLabel}
          aria-pressed={compact}
          className="win-ctrl is-compact-toggle"
          onClick={() => triggerCompactToggle(bridge)}
          title={`${compactLabel}（${COMPACT_KEYS}）`}
          type="button"
        >
          {compact ? (
            // 恢复窗口：一台横放的显示器（14×14 光学统一，strokeWidth 1.35）。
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
              <rect height="8" rx="1.6" width="11" x="1.5" y="2" />
              <path d="M4.5 12h5" />
            </svg>
          ) : (
            // 小窗模式：一部竖放的手机（14×14 光学统一，strokeWidth 1.35）。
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
            aria-label={"最小化"}
            className="win-ctrl"
            onClick={() => bridge.minimize()}
            title={"最小化"}
            type="button"
          >
            <svg
              aria-hidden
              fill="none"
              height="14"
              stroke="currentColor"
              strokeLinecap="round"
              strokeWidth="1.35"
              viewBox="0 0 14 14"
              width="14"
            >
              <path d="M2.5 7h9" />
            </svg>
          </button>
          {showMaximizeBtn ? (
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
            </button>
          ) : null}
          <button
            aria-label={"关闭"}
            className="win-ctrl is-close"
            onClick={() => bridge.close()}
            title={"关闭"}
            type="button"
          >
            <svg
              aria-hidden
              fill="none"
              height="14"
              stroke="currentColor"
              strokeLinecap="round"
              strokeWidth="1.35"
              viewBox="0 0 14 14"
              width="14"
            >
              <path d="M3 3l8 8M11 3l-8 8" />
            </svg>
          </button>
        </>
      )}
    </div>
  );
});

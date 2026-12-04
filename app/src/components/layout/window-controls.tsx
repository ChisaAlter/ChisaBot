import { memo } from "react";
import {
  canCompact,
  type DesktopWindowBridge,
  triggerCompactToggle,
  triggerMaximizeToggle,
} from "@/lib/desktop-window";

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

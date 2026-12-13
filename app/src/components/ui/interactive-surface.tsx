import type { ComponentProps, MouseEventHandler } from "react";
import { cn } from "@/lib/utils";

export interface InteractiveSurfaceProps extends ComponentProps<"div"> {
  /** 铺满外层容器的主交互 `<button type="button">` 可访问名称（WCAG 2.2 SC 4.1.2 / ARIA14）。 */
  triggerLabel: string;
  /** 主区域点击或键盘激活回调。 */
  onTrigger: MouseEventHandler<HTMLButtonElement>;
  /** 禁用主区域触发按钮（次要操作按钮可各自控制禁用态）。 */
  triggerDisabled?: boolean;
  triggerClassName?: string;
  triggerTestId?: string;
}

/**
 * 共享无障碍可交互表面原语（兄弟覆盖层模式，WCAG 2.2 SC 2.1.1 / 4.1.2 / G108 / G202）：
 * - 外层为非交互 `<div>`，可自由承载拖拽等容器事件；
 * - 主操作由绝对定位铺满容器的原生 `<button type="button">` 承担；
 * - 次要操作控件置于 `<InteractiveSurfaceActions>`（`relative z-10 pointer-events-auto`）中，与主按钮严格为兄弟层级，彻底消除嵌套交互控件；
 * - 焦点环通过 `:has([data-slot="interactive-surface-trigger"]:focus-visible)` 内缩描边，兼容 `overflow-hidden` 卡片。
 */
export function InteractiveSurface({
  triggerLabel,
  onTrigger,
  triggerDisabled = false,
  triggerClassName,
  triggerTestId,
  className,
  children,
  ...props
}: InteractiveSurfaceProps) {
  return (
    <div
      className={cn(
        "relative has-[[data-slot=interactive-surface-trigger]:focus-visible]:outline-2 has-[[data-slot=interactive-surface-trigger]:focus-visible]:outline-solid has-[[data-slot=interactive-surface-trigger]:focus-visible]:-outline-offset-2 has-[[data-slot=interactive-surface-trigger]:focus-visible]:outline-[var(--focus-line)]",
        className,
      )}
      data-slot="interactive-surface"
      {...props}
    >
      <button
        aria-label={triggerLabel}
        className={cn(
          "absolute inset-0 z-0 cursor-pointer rounded-[inherit] border-0 bg-transparent p-0 focus-visible:outline-none disabled:cursor-not-allowed",
          triggerClassName,
        )}
        data-slot="interactive-surface-trigger"
        data-testid={triggerTestId}
        disabled={triggerDisabled}
        onClick={onTrigger}
        type="button"
      />
      {children}
    </div>
  );
}

/**
 * 置于 `InteractiveSurface` 之上的次要交互按钮层，确保点击与键盘焦点独立于主覆盖按钮。
 */
export function InteractiveSurfaceActions({
  className,
  ...props
}: ComponentProps<"div">) {
  return (
    <div
      className={cn("pointer-events-auto relative z-10", className)}
      data-slot="interactive-surface-actions"
      {...props}
    />
  );
}

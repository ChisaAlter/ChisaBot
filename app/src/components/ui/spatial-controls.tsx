import {
  IconArrowDown,
  IconArrowLeft,
  IconArrowRight,
  IconArrowUp,
  IconFocusCentered,
  IconMinus,
  IconPlus,
} from "@tabler/icons-react";
import type { CSSProperties } from "react";
import { Button } from "@/components/ui/button";
import { announceStatus } from "@/components/ui/live-announcer";
import { cn } from "@/lib/utils";

/**
 * 以 polite 模式播报空间微调状态（如触达边界、恢复默认或应用预设），自带去重防快速步进刷屏。
 */
export function announceSpatialStatus(message: string): void {
  announceStatus(message, { politeness: "polite", dedupeMs: 650 });
}

export interface DirectionalPanPadProps {
  /** 单步平移回调：dx ∈ {-1, 0, 1}，dy ∈ {-1, 0, 1}。 */
  onPan: (dx: number, dy: number) => void;
  /** 居中或重置回调；传入时在方向条中间渲染重置按钮。 */
  onReset?: () => void;
  ariaLabel?: string;
  leftLabel?: string;
  upLabel?: string;
  resetLabel?: string;
  downLabel?: string;
  rightLabel?: string;
  disabled?: boolean;
  disableReset?: boolean;
  testIdPrefix?: string;
  className?: string;
}

/**
 * 共享单指针方向平移与居中重置控制条（WCAG 2.2 SC 2.5.7 / G219）。
 * 每个按钮使用 `Button` `size="icon-sm"`（28×28 CSS px ≥ 24×24 最小点击目标）并带 `focus-visible` 焦点环。
 */
export function DirectionalPanPad({
  onPan,
  onReset,
  ariaLabel = "位置微调",
  leftLabel = "向左移动",
  upLabel = "向上移动",
  resetLabel = "居中重置",
  downLabel = "向下移动",
  rightLabel = "向右移动",
  disabled = false,
  disableReset = false,
  testIdPrefix,
  className,
}: DirectionalPanPadProps) {
  return (
    <fieldset
      aria-label={ariaLabel}
      className={cn("m-0 inline-flex items-center gap-1 border-0 p-0", className)}
      data-testid={testIdPrefix ? `${testIdPrefix}-pad` : undefined}
    >
      <Button
        aria-label={leftLabel}
        data-testid={testIdPrefix ? `${testIdPrefix}-left` : undefined}
        disabled={disabled}
        onClick={() => onPan(-1, 0)}
        size="icon-sm"
        title={leftLabel}
        type="button"
        variant="outline"
      >
        <IconArrowLeft aria-hidden="true" className="size-3.5" />
      </Button>
      <Button
        aria-label={upLabel}
        data-testid={testIdPrefix ? `${testIdPrefix}-up` : undefined}
        disabled={disabled}
        onClick={() => onPan(0, -1)}
        size="icon-sm"
        title={upLabel}
        type="button"
        variant="outline"
      >
        <IconArrowUp aria-hidden="true" className="size-3.5" />
      </Button>
      {onReset ? (
        <Button
          aria-label={resetLabel}
          data-testid={testIdPrefix ? `${testIdPrefix}-reset` : undefined}
          disabled={disabled || disableReset}
          onClick={onReset}
          size="icon-sm"
          title={resetLabel}
          type="button"
          variant="outline"
        >
          <IconFocusCentered aria-hidden="true" className="size-3.5" />
        </Button>
      ) : null}
      <Button
        aria-label={downLabel}
        data-testid={testIdPrefix ? `${testIdPrefix}-down` : undefined}
        disabled={disabled}
        onClick={() => onPan(0, 1)}
        size="icon-sm"
        title={downLabel}
        type="button"
        variant="outline"
      >
        <IconArrowDown aria-hidden="true" className="size-3.5" />
      </Button>
      <Button
        aria-label={rightLabel}
        data-testid={testIdPrefix ? `${testIdPrefix}-right` : undefined}
        disabled={disabled}
        onClick={() => onPan(1, 0)}
        size="icon-sm"
        title={rightLabel}
        type="button"
        variant="outline"
      >
        <IconArrowRight aria-hidden="true" className="size-3.5" />
      </Button>
    </fieldset>
  );
}

export interface ZoomControlBarProps {
  value: number;
  min?: number;
  max?: number;
  step?: number;
  buttonStep?: number;
  onChange: (next: number) => void;
  disabled?: boolean;
  sliderLabel?: string;
  zoomOutLabel?: string;
  zoomInLabel?: string;
  rangeClassName?: string;
  rangeStyle?: CSSProperties;
  sliderTestId?: string;
  zoomOutTestId?: string;
  zoomInTestId?: string;
  showReadout?: boolean;
  className?: string;
}

/**
 * 共享单指针缩放控制条：缩小按钮 + 滑块 + 放大按钮 + 倍率读数。
 */
export function ZoomControlBar({
  value,
  min = 1,
  max = 4,
  step = 0.01,
  buttonStep = 0.25,
  onChange,
  disabled = false,
  sliderLabel = "缩放",
  zoomOutLabel = "缩小",
  zoomInLabel = "放大",
  rangeClassName = "appearance-range",
  rangeStyle,
  sliderTestId,
  zoomOutTestId,
  zoomInTestId,
  showReadout = true,
  className,
}: ZoomControlBarProps) {
  return (
    <div className={cn("flex items-center gap-2", className)}>
      <Button
        aria-label={zoomOutLabel}
        data-testid={zoomOutTestId}
        disabled={disabled || value <= min + 1e-4}
        onClick={() => onChange(value - buttonStep)}
        size="icon-sm"
        title={zoomOutLabel}
        type="button"
        variant="outline"
      >
        <IconMinus aria-hidden="true" className="size-3.5" />
      </Button>
      <input
        aria-label={sliderLabel}
        className={cn("min-w-24 flex-1", rangeClassName)}
        data-testid={sliderTestId}
        disabled={disabled}
        max={max}
        min={min}
        onChange={(event) => onChange(Number(event.target.value))}
        onInput={(event) => onChange(Number(event.currentTarget.value))}
        step={step}
        style={rangeStyle}
        type="range"
        value={value}
      />
      <Button
        aria-label={zoomInLabel}
        data-testid={zoomInTestId}
        disabled={disabled || value >= max - 1e-4}
        onClick={() => onChange(value + buttonStep)}
        size="icon-sm"
        title={zoomInLabel}
        type="button"
        variant="outline"
      >
        <IconPlus aria-hidden="true" className="size-3.5" />
      </Button>
      {showReadout ? (
        <span className="min-w-9 text-right font-mono text-xs text-[var(--ink-3)] tabular-nums">
          {`${value.toFixed(1)}×`}
        </span>
      ) : null}
    </div>
  );
}

export interface SpatialStepperProps {
  label: string;
  decreaseLabel: string;
  increaseLabel: string;
  onDecrease: () => void;
  onIncrease: () => void;
  disabled?: boolean;
  disableDecrease?: boolean;
  disableIncrease?: boolean;
  decreaseTestId?: string;
  increaseTestId?: string;
  valueText?: string;
  className?: string;
}

/**
 * 共享单指针尺寸/偏移步进器（宽、高、垂直位置等），按钮严格 ≥ 28×28px。
 */
export function SpatialStepper({
  label,
  decreaseLabel,
  increaseLabel,
  onDecrease,
  onIncrease,
  disabled = false,
  disableDecrease = false,
  disableIncrease = false,
  decreaseTestId,
  increaseTestId,
  valueText,
  className,
}: SpatialStepperProps) {
  return (
    <fieldset
      aria-label={label}
      className={cn(
        "m-0 flex items-center justify-between gap-2 border-0 p-0",
        className,
      )}
    >
      <span className="text-xs font-medium text-[var(--ink-2)]">{label}</span>
      <div className="flex items-center gap-1">
        {valueText ? (
          <span className="mr-1 font-mono text-[11px] text-[var(--ink-3)] tabular-nums">
            {valueText}
          </span>
        ) : null}
        <Button
          aria-label={decreaseLabel}
          data-testid={decreaseTestId}
          disabled={disabled || disableDecrease}
          onClick={onDecrease}
          size="icon-sm"
          title={decreaseLabel}
          type="button"
          variant="outline"
        >
          <IconMinus aria-hidden="true" className="size-3.5" />
        </Button>
        <Button
          aria-label={increaseLabel}
          data-testid={increaseTestId}
          disabled={disabled || disableIncrease}
          onClick={onIncrease}
          size="icon-sm"
          title={increaseLabel}
          type="button"
          variant="outline"
        >
          <IconPlus aria-hidden="true" className="size-3.5" />
        </Button>
      </div>
    </fieldset>
  );
}

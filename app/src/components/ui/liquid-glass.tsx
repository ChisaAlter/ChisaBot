import {
  type ButtonHTMLAttributes,
  type CSSProperties,
  type FocusEvent,
  type HTMLAttributes,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { useExternalConnection, useTimeout, useWindowEvent } from "@/hooks";
import { cn } from "@/lib/utils";

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/* ============================================================================
 * 1. GlassLens & GlassTabs（水平 / 纵向弹性透镜轨道）
 * ============================================================================ */

export type GlassTabsOrientation = "horizontal" | "vertical";
export type GlassTabsSize = "sm" | "default";
export type GlassTabTone = "default" | "ok" | "warn" | "danger";

const LENS_BASE_WIDTH_PX = 100;

export interface GlassLensProps {
  orientation?: GlassTabsOrientation;
  /** 水平模式为 X 偏移（px），纵向模式为 Y 偏移（px）。 */
  offset: number;
  /** 水平模式为透镜宽度（px），纵向模式可选高度（px）。 */
  size?: number;
  /** 是否开启动画（首帧与窗口缩放时为 false，避免飞入伪影）。 */
  animate?: boolean;
  /** 是否可见（未找到激活项时隐藏）。 */
  visible?: boolean;
  className?: string;
  style?: CSSProperties;
}

/**
 * 弹性折射透镜指示器：
 * - 水平态固定 100px 基准宽 + 纯 GPU `translateX(...) scaleX(...)`（零 width 布局过渡，仅 `will-change: transform`）；
 * - 纵向态配合 B 方案 58px 水晶微轨（`.mini-bot-track` / `.mini-lens`）；
 * - 挂 `data-surface="control"` 保持零额外 `backdrop-filter` 预算开销。
 */
export function GlassLens({
  orientation = "horizontal",
  offset,
  size,
  animate = true,
  visible = true,
  className,
  style,
}: GlassLensProps) {
  const isVertical = orientation === "vertical";
  const scaleX =
    !isVertical && size !== undefined && size > 0
      ? size / LENS_BASE_WIDTH_PX
      : 1;
  const lensStyle: CSSProperties = {
    ...style,
    transform: isVertical
      ? `translateY(${offset}px)`
      : `translateX(${offset}px) scaleX(${scaleX})`,
    ...(isVertical && size !== undefined ? { height: `${size}px` } : undefined),
    ...(!animate || prefersReducedMotion() ? { transition: "none" } : undefined),
    ...(!visible ? { opacity: 0 } : undefined),
  };

  return (
    <div
      aria-hidden="true"
      className={cn(
        "lg-lens",
        isVertical && "lg-lens-vertical",
        className,
      )}
      data-orientation={orientation}
      data-surface="control"
      style={lensStyle}
    />
  );
}

export interface GlassTabItem<T extends string = string> {
  readonly value: T;
  readonly label: ReactNode;
  readonly badge?: ReactNode;
  readonly tone?: GlassTabTone;
  readonly title?: string;
  readonly ariaLabel?: string;
  /** 可选自定义 tab 元素 ID（优先于 `idPrefix` 生成值）。 */
  readonly id?: string;
  /** 可选自定义 `aria-controls` 目标面板 ID（优先于 `getPanelId`/`idPrefix` 生成值）。 */
  readonly controlsId?: string;
  readonly disabled?: boolean;
  readonly className?: string;
  readonly testId?: string;
}

export interface GlassTabRenderState {
  readonly active: boolean;
  readonly tabProps: ButtonHTMLAttributes<HTMLButtonElement> & {
    readonly ref: (el: HTMLButtonElement | null) => void;
    readonly "data-glass-tab": string;
    readonly "data-active"?: "true";
  };
}

export interface GlassTabsProps<T extends string = string> {
  value: T;
  onValueChange: (value: T) => void;
  items: readonly GlassTabItem<T>[];
  orientation?: GlassTabsOrientation;
  /** 控件高度档位：`sm`（27px，微轨/工具条/弹层），`default`（32px，页面主分段/设置页签）。 */
  size?: GlassTabsSize;
  role?: "tablist" | "radiogroup";
  ariaLabel?: string;
  disabled?: boolean;
  className?: string;
  lensClassName?: string;
  tabClassName?: string;
  testId?: string;
  /** 为 `role="tablist"` 生成确定性 tab `id` 与 `aria-controls` 前缀（配合面板 `aria-labelledby`）。 */
  idPrefix?: string;
  /** 可选自定义每个值对应的受控面板 ID。 */
  getPanelId?: (value: T) => string;
  /** 透镜相对激活项坐标的内缩偏移（水平默认 0，纵向默认 3px 匹配原型 offsetTop - 3）。 */
  lensInset?: number;
  /** 可选自定义每一项渲染（例如 B 方案微轨含头像、运行绿点与右侧黑胶囊提示）。 */
  renderTab?: (
    item: GlassTabItem<T>,
    state: GlassTabRenderState,
  ) => ReactNode;
  id?: string;
  style?: CSSProperties;
}

interface LensMetrics {
  offset: number;
  size: number | undefined;
  ready: boolean;
  animate: boolean;
}

export function GlassTabs<T extends string = string>({
  value,
  onValueChange,
  items,
  orientation = "horizontal",
  size = "sm",
  role = "tablist",
  ariaLabel,
  disabled = false,
  className,
  lensClassName,
  tabClassName,
  testId,
  idPrefix,
  getPanelId,
  lensInset,
  renderTab,
  id,
  style,
}: GlassTabsProps<T>) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const buttonRefs = useRef<Map<T, HTMLButtonElement>>(new Map());
  const hasMeasuredRef = useRef(false);
  const prevValueRef = useRef<T>(value);

  const isVertical = orientation === "vertical";
  const resolvedInset = lensInset ?? (isVertical ? 3 : 0);

  const [metrics, setMetrics] = useState<LensMetrics>({
    offset: 0,
    size: undefined,
    ready: false,
    animate: false,
  });

  const measure = useCallback(
    (animate: boolean) => {
      const activeBtn = buttonRefs.current.get(value);
      if (!activeBtn) {
        setMetrics((prev) =>
          prev.ready ? { ...prev, ready: false, animate: false } : prev,
        );
        return;
      }
      const nextOffset = isVertical
        ? activeBtn.offsetTop - resolvedInset
        : activeBtn.offsetLeft - resolvedInset;
      const nextSize = isVertical
        ? activeBtn.offsetHeight || undefined
        : activeBtn.offsetWidth || undefined;

      setMetrics((prev) => {
        if (
          prev.ready &&
          prev.offset === nextOffset &&
          prev.size === nextSize &&
          prev.animate === animate
        ) {
          return prev;
        }
        return {
          offset: nextOffset,
          size: nextSize,
          ready: true,
          animate,
        };
      });
    },
    [isVertical, resolvedInset, value],
  );

  useLayoutEffect(() => {
    if (items.length === 0) return;
    const valueChanged = prevValueRef.current !== value;
    prevValueRef.current = value;
    const shouldAnimate = hasMeasuredRef.current && valueChanged;
    measure(shouldAnimate);
    hasMeasuredRef.current = true;
  }, [items.length, measure, value]);

  const handleResize = useCallback(() => {
    measure(false);
  }, [measure]);
  const handleResizeRef = useRef(handleResize);
  handleResizeRef.current = handleResize;

  const tabObserveKey = items.map((i) => i.value).join("\0");

  // 监听容器与每一个 tab 自身尺寸变化（异步字体加载 / 角标增减 / 文案切换均实时同步透镜宽）
  useExternalConnection(tabObserveKey || true, (_key, signal) => {
    const container = containerRef.current;
    if (!container) return;

    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(() => handleResizeRef.current());
      ro.observe(container);
      for (const btn of buttonRefs.current.values()) {
        ro.observe(btn);
      }
    }

    if (typeof document !== "undefined" && document.fonts?.ready) {
      void document.fonts.ready.then(() => {
        if (!signal.aborted) handleResizeRef.current();
      });
    }

    return () => {
      ro?.disconnect();
    };
  });

  useWindowEvent("resize", handleResize);

  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      if (disabled) return;
      const enabledItems = items.filter((item) => !item.disabled);
      if (enabledItems.length === 0) return;

      const currentIdx = Math.max(
        0,
        enabledItems.findIndex((item) => item.value === value),
      );
      let nextIdx = currentIdx;

      if (isVertical) {
        if (event.key === "ArrowDown") {
          nextIdx = (currentIdx + 1) % enabledItems.length;
        } else if (event.key === "ArrowUp") {
          nextIdx =
            (currentIdx - 1 + enabledItems.length) % enabledItems.length;
        } else if (event.key === "Home") {
          nextIdx = 0;
        } else if (event.key === "End") {
          nextIdx = enabledItems.length - 1;
        } else {
          return;
        }
      } else {
        if (event.key === "ArrowRight") {
          nextIdx = (currentIdx + 1) % enabledItems.length;
        } else if (event.key === "ArrowLeft") {
          nextIdx =
            (currentIdx - 1 + enabledItems.length) % enabledItems.length;
        } else if (event.key === "Home") {
          nextIdx = 0;
        } else if (event.key === "End") {
          nextIdx = enabledItems.length - 1;
        } else {
          return;
        }
      }

      event.preventDefault();
      const target = enabledItems[nextIdx];
      if (!target) return;
      if (target.value !== value) {
        onValueChange(target.value);
      }
      buttonRefs.current.get(target.value)?.focus();
    },
    [disabled, isVertical, items, onValueChange, value],
  );

  const itemRole = role === "radiogroup" ? "radio" : "tab";
  const activeFallback = items.some((i) => i.value === value && !disabled && !i.disabled)
    ? value
    : items.find((i) => !disabled && !i.disabled)?.value;

  const content = (
    <>
      <GlassLens
        animate={metrics.animate}
        className={lensClassName}
        offset={metrics.offset}
        orientation={orientation}
        size={isVertical ? undefined : metrics.size}
        visible={metrics.ready}
      />
      {items.map((item) => {
        const active = item.value === value;
        const itemDisabled = disabled || Boolean(item.disabled);
        const tabIndex: 0 | -1 = itemDisabled
          ? -1
          : item.value === activeFallback
            ? 0
            : -1;

        const refCallback = (el: HTMLButtonElement | null) => {
          if (el) {
            buttonRefs.current.set(item.value, el);
          } else {
            buttonRefs.current.delete(item.value);
          }
        };

        const tabId =
          itemRole === "tab"
            ? (item.id ??
              (idPrefix ? `${idPrefix}-tab-${item.value}` : undefined))
            : item.id;
        const controlsId =
          itemRole === "tab"
            ? (item.controlsId ??
              (getPanelId
                ? getPanelId(item.value)
                : idPrefix
                  ? `${idPrefix}-panel-${item.value}`
                  : undefined))
            : undefined;

        const tabProps: GlassTabRenderState["tabProps"] = {
          ref: refCallback,
          type: "button",
          role: itemRole,
          ...(tabId ? { id: tabId } : {}),
          ...(controlsId ? { "aria-controls": controlsId } : {}),
          ...(itemRole === "tab"
            ? { "aria-selected": active }
            : { "aria-checked": active }),
          "aria-label": item.ariaLabel,
          title: item.title,
          disabled: itemDisabled,
          tabIndex,
          "data-glass-tab": item.value,
          "data-active": active ? "true" : undefined,
          className: cn("lg-tab", active && "on", tabClassName, item.className),
          onClick: () => {
            if (!itemDisabled && item.value !== value) {
              onValueChange(item.value);
            }
          },
        };

        if (renderTab) {
          return (
            <span
              className="contents"
              key={item.value}
              role="presentation"
            >
              {renderTab(item, { active, tabProps })}
            </span>
          );
        }

        return (
          <button
            data-testid={item.testId}
            data-tone={item.tone && item.tone !== "default" ? item.tone : undefined}
            key={item.value}
            {...tabProps}
          >
            {item.label}
            {item.badge !== undefined ? item.badge : null}
          </button>
        );
      })}
    </>
  );

  const sharedClass = cn(isVertical ? "lg-tabs-vertical" : "lg-tabs", className);

  if (role === "radiogroup") {
    return (
      <div
        aria-label={ariaLabel}
        aria-orientation={orientation}
        className={sharedClass}
        data-glass-tabs=""
        data-orientation={orientation}
        data-size={size}
        data-testid={testId}
        id={id}
        onKeyDown={handleKeyDown}
        ref={containerRef}
        role="radiogroup"
        style={style}
      >
        {content}
      </div>
    );
  }

  return (
    <div
      aria-label={ariaLabel}
      aria-orientation={orientation}
      className={sharedClass}
      data-glass-tabs=""
      data-orientation={orientation}
      data-size={size}
      data-testid={testId}
      id={id}
      onKeyDown={handleKeyDown}
      ref={containerRef}
      role="tablist"
      style={style}
    >
      {content}
    </div>
  );
}

/* ============================================================================
 * 2. GlassButtonGroup（共享光晕动作组，零 Gooey 黏连）
 * ============================================================================ */

export interface GlassButtonGroupProps extends HTMLAttributes<HTMLDivElement> {
  /** 光晕胶囊相对容器内边距的偏移修正（默认 3px，对应 padding: 3px）。 */
  glowInset?: number;
  ariaLabel?: string;
}

export function GlassButtonGroup({
  glowInset = 3,
  ariaLabel,
  className,
  children,
  onPointerOver,
  onPointerLeave,
  onFocus,
  onBlur,
  ...props
}: GlassButtonGroupProps) {
  const groupRef = useRef<HTMLDivElement | null>(null);
  const [glow, setGlow] = useState<{
    active: boolean;
    animate: boolean;
    left: number;
    rightEdge: number;
  }>({ active: false, animate: false, left: 0, rightEdge: 0 });

  const trackTarget = useCallback(
    (target: EventTarget | null) => {
      if (!(target instanceof HTMLElement)) return;
      const item = target.closest<HTMLElement>(
        "[data-glass-group-item], .lg-group-item",
      );
      if (!item || !groupRef.current?.contains(item)) return;
      const left = Math.max(0, item.offsetLeft - glowInset);
      const rightEdge = left + Math.max(0, item.offsetWidth);
      setGlow((prev) => ({
        active: true,
        animate: prev.active,
        left,
        rightEdge,
      }));
    },
    [glowInset],
  );

  const handlePointerOver = useCallback(
    (event: PointerEvent<HTMLDivElement>) => {
      trackTarget(event.target);
      onPointerOver?.(event);
    },
    [onPointerOver, trackTarget],
  );

  const handlePointerLeave = useCallback(
    (event: PointerEvent<HTMLDivElement>) => {
      setGlow((prev) => (prev.active ? { ...prev, active: false } : prev));
      onPointerLeave?.(event);
    },
    [onPointerLeave],
  );

  const handleFocus = useCallback(
    (event: FocusEvent<HTMLDivElement>) => {
      trackTarget(event.target);
      onFocus?.(event);
    },
    [onFocus, trackTarget],
  );

  const handleBlur = useCallback(
    (event: FocusEvent<HTMLDivElement>) => {
      if (
        !(event.relatedTarget instanceof Node) ||
        !groupRef.current?.contains(event.relatedTarget)
      ) {
        setGlow((prev) => (prev.active ? { ...prev, active: false } : prev));
      }
      onBlur?.(event);
    },
    [onBlur],
  );

  return (
    <div
      aria-label={ariaLabel}
      className={cn(
        "lg-btn-group lg-surface",
        glow.active && "hovering",
        className,
      )}
      data-glass-group=""
      data-surface="elevated"
      onBlur={handleBlur}
      onFocus={handleFocus}
      onPointerLeave={handlePointerLeave}
      onPointerOver={handlePointerOver}
      ref={groupRef}
      role="group"
      {...props}
    >
      <div
        aria-hidden="true"
        className="lg-group-glow"
        data-glow-snap={glow.animate ? undefined : "true"}
        style={{
          clipPath: `inset(0px calc(100% - ${glow.rightEdge}px) 0px ${glow.left}px round 999px)`,
        }}
      />
      {children}
    </div>
  );
}

export type GlassButtonGroupItemProps = ButtonHTMLAttributes<HTMLButtonElement>;

export function GlassButtonGroupItem({
  className,
  type = "button",
  ...props
}: GlassButtonGroupItemProps) {
  return (
    <button
      className={cn("lg-group-item", className)}
      data-glass-group-item=""
      type={type}
      {...props}
    />
  );
}

export function GlassButtonGroupSeparator({
  className,
}: {
  className?: string;
}) {
  return <span aria-hidden="true" className={cn("lg-group-sep", className)} />;
}

/* ============================================================================
 * 3. GlassSlideToConfirm（弹簧防误触滑动确认轨道）
 * ============================================================================ */

export interface GlassSlideToConfirmProps {
  /** 常态提示文案（如「滑动停止全部后台任务」）。 */
  idleLabel: string;
  /** 确认执行中的提示文案。 */
  busyLabel?: string;
  /** 确认完成后的提示文案。 */
  doneLabel?: string;
  /** 滑块内常态图标/字符（默认 "→"）。 */
  thumbContent?: ReactNode;
  /** 执行中滑块字符（默认 "…"）。 */
  busyThumbContent?: ReactNode;
  /** 外观语义：高风险操作使用 "danger"。 */
  variant?: "danger" | "default";
  /** 触发确认的比例阈值（默认 0.84，与锁定原型一致）。 */
  threshold?: number;
  /** 完成后自动复位的毫秒数（默认 2000，设 0 则保持已确认态）。 */
  autoResetMs?: number;
  disabled?: boolean;
  className?: string;
  ariaLabel?: string;
  onConfirm: () => void | Promise<void>;
}

type SlidePhase = "idle" | "dragging" | "busy" | "confirmed";

const THUMB_BASE_WIDTH = 42;
const TRACK_PADDING_X = 6;

/** 解析计算样式里的 translateX（px）；无法解析时返回 null。 */
export function parseTranslateX(
  transform: string | null | undefined,
): number | null {
  if (!transform || transform === "none") return null;
  const trimmed = transform.trim();
  const matrix3d = /^matrix3d\((.+)\)$/.exec(trimmed);
  if (matrix3d?.[1]) {
    const parts = matrix3d[1]
      .split(",")
      .map((part) => Number.parseFloat(part));
    if (parts.length >= 16 && parts.every((n) => Number.isFinite(n))) {
      return parts[12] ?? null;
    }
    return null;
  }
  const matrix = /^matrix\((.+)\)$/.exec(trimmed);
  if (matrix?.[1]) {
    const parts = matrix[1]
      .split(",")
      .map((part) => Number.parseFloat(part));
    if (parts.length >= 6 && parts.every((n) => Number.isFinite(n))) {
      return parts[4] ?? null;
    }
    return null;
  }
  return null;
}

/** 读取滑块当前屏幕上的 translateX；过渡中途中断时从视觉位置接手，避免跳回目标值。 */
function readThumbOffset(
  thumb: HTMLElement | null,
  fallback: number,
): number {
  if (
    !thumb ||
    typeof window === "undefined" ||
    typeof window.getComputedStyle !== "function"
  ) {
    return fallback;
  }
  try {
    const parsed = parseTranslateX(window.getComputedStyle(thumb).transform);
    return parsed !== null && Number.isFinite(parsed) ? parsed : fallback;
  } catch {
    return fallback;
  }
}

export function GlassSlideToConfirm({
  idleLabel,
  busyLabel = "正在处理…",
  doneLabel = "✓ 已完成",
  thumbContent = "→",
  busyThumbContent = "…",
  variant = "default",
  threshold = 0.84,
  autoResetMs = 2000,
  disabled = false,
  className,
  ariaLabel,
  onConfirm,
}: GlassSlideToConfirmProps) {
  const trackRef = useRef<HTMLDivElement | null>(null);
  const thumbRef = useRef<HTMLButtonElement | null>(null);
  const dragRef = useRef({
    active: false,
    startX: 0,
    maxX: 0,
    x: 0,
  });
  const mountedRef = useRef(true);

  const [phase, setPhase] = useState<SlidePhase>("idle");
  const [offsetX, setOffsetX] = useState(0);
  const [animateSpring, setAnimateSpring] = useState(false);

  useLayoutEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useTimeout(
    () => {
      dragRef.current.x = 0;
      setAnimateSpring(true);
      setOffsetX(0);
      setPhase("idle");
    },
    phase === "confirmed" && autoResetMs > 0 ? autoResetMs : null,
  );

  const computeMaxX = useCallback(() => {
    const trackW = trackRef.current?.clientWidth ?? 0;
    const thumbW = thumbRef.current?.offsetWidth || THUMB_BASE_WIDTH;
    return Math.max(0, trackW - thumbW - TRACK_PADDING_X);
  }, []);

  const runConfirm = useCallback(async () => {
    const maxX = computeMaxX();
    dragRef.current.x = maxX;
    setAnimateSpring(true);
    setOffsetX(maxX);
    setPhase("busy");

    try {
      await onConfirm();
      if (!mountedRef.current) return;
      setPhase("confirmed");
    } catch {
      if (!mountedRef.current) return;
      dragRef.current.x = 0;
      setAnimateSpring(true);
      setOffsetX(0);
      setPhase("idle");
    }
  }, [computeMaxX, onConfirm]);

  const handlePointerDown = useCallback(
    (event: PointerEvent<HTMLButtonElement>) => {
      if (disabled || phase === "busy" || phase === "confirmed") return;
      event.stopPropagation();
      const maxX = computeMaxX();
      const visualX = readThumbOffset(thumbRef.current, dragRef.current.x);
      dragRef.current = {
        active: true,
        startX: event.clientX - visualX,
        maxX,
        x: visualX,
      };
      setAnimateSpring(false);
      setOffsetX(visualX);
      setPhase("dragging");
      event.currentTarget.setPointerCapture?.(event.pointerId);
    },
    [computeMaxX, disabled, phase],
  );

  const handlePointerMove = useCallback(
    (event: PointerEvent<HTMLButtonElement>) => {
      if (!dragRef.current.active) return;
      const clamped = Math.max(
        0,
        Math.min(dragRef.current.maxX, event.clientX - dragRef.current.startX),
      );
      dragRef.current.x = clamped;
      setOffsetX(clamped);
    },
    [],
  );

  const finishDrag = useCallback(() => {
    if (!dragRef.current.active) return;
    dragRef.current.active = false;
    const { x, maxX } = dragRef.current;
    if (maxX > 0 && x >= maxX * threshold) {
      void runConfirm();
    } else {
      dragRef.current.x = 0;
      setAnimateSpring(true);
      setOffsetX(0);
      setPhase("idle");
    }
  }, [runConfirm, threshold]);

  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLButtonElement>) => {
      if (disabled || phase === "busy" || phase === "confirmed") return;
      const maxX = computeMaxX();
      const step = Math.max(1, Math.round(maxX * 0.2));

      if (event.key === "ArrowRight") {
        event.preventDefault();
        if (maxX <= 0) return;
        dragRef.current.maxX = maxX;
        const visualX = readThumbOffset(thumbRef.current, dragRef.current.x);
        const nextX = Math.min(maxX, visualX + step);
        dragRef.current.x = nextX;
        setAnimateSpring(true);
        setOffsetX(nextX);
        if (nextX >= maxX * threshold) {
          void runConfirm();
        }
      } else if (event.key === "ArrowLeft") {
        event.preventDefault();
        dragRef.current.maxX = maxX;
        const visualX = readThumbOffset(thumbRef.current, dragRef.current.x);
        const nextX = Math.max(0, visualX - step);
        dragRef.current.x = nextX;
        setAnimateSpring(true);
        setOffsetX(nextX);
        if (nextX === 0) setPhase("idle");
      } else if (event.key === "Home" || event.key === "Escape") {
        event.preventDefault();
        dragRef.current.x = 0;
        setAnimateSpring(true);
        setOffsetX(0);
        setPhase("idle");
      } else if (event.key === "End") {
        // 跳至阈值前一档（80%），仍需用户再按一次 ArrowRight 才触发高危确认，防误触
        event.preventDefault();
        if (maxX <= 0) return;
        dragRef.current.maxX = maxX;
        const preConfirmX = Math.min(
          maxX,
          Math.max(0, Math.floor(maxX * Math.max(0.5, threshold - 0.05))),
        );
        dragRef.current.x = preConfirmX;
        setAnimateSpring(true);
        setOffsetX(preConfirmX);
      }
    },
    [computeMaxX, disabled, phase, runConfirm, threshold],
  );

  const labelText =
    phase === "busy"
      ? busyLabel
      : phase === "confirmed"
        ? doneLabel
        : idleLabel;

  const progressPct =
    phase === "confirmed"
      ? 100
      : dragRef.current.maxX > 0
        ? Math.round((offsetX / dragRef.current.maxX) * 100)
        : 0;

  const transitionValue =
    animateSpring && !prefersReducedMotion()
      ? "transform 340ms var(--ease-gel)"
      : "none";
  const fillTransitionValue =
    animateSpring && !prefersReducedMotion()
      ? "width 340ms var(--ease-gel)"
      : "none";

  return (
    <div
      className={cn(
        "lg-slide-track",
        variant === "danger" && "danger",
        phase === "confirmed" && "confirmed",
        phase === "busy" && "is-busy",
        disabled && "is-disabled",
        className,
      )}
      data-slide-confirm=""
      data-state={phase}
      ref={trackRef}
    >
      <div
        aria-hidden="true"
        className="lg-slide-fill"
        style={{
          width:
            phase === "confirmed"
              ? "100%"
              : `${offsetX + THUMB_BASE_WIDTH}px`,
          transition: fillTransitionValue,
        }}
      />
      <span className="lg-slide-label">{labelText}</span>
      <button
        aria-disabled={disabled || undefined}
        aria-label={ariaLabel ?? idleLabel}
        aria-valuemax={100}
        aria-valuemin={0}
        aria-valuenow={progressPct}
        aria-valuetext={labelText}
        className="lg-slide-thumb"
        data-surface="elevated"
        disabled={disabled}
        onKeyDown={handleKeyDown}
        onPointerCancel={finishDrag}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={finishDrag}
        ref={thumbRef}
        role="slider"
        style={{
          transform: `translateX(${offsetX}px)`,
          transition: transitionValue,
          opacity: phase === "confirmed" ? 0 : 1,
        }}
        type="button"
      >
        {phase === "busy" ? busyThumbContent : thumbContent}
      </button>
    </div>
  );
}

/* ============================================================================
 * 4. GlassSweep & useGlassSweep（单次斜向镜面扫光容器与钩子）
 * ============================================================================ */

const SWEEP_DURATION_MS = 680;

/** 命令式触发任意 `.lg-surface` 容器内的 `.lg-sweep-overlay` 单次扫光。 */
export function triggerGlassSweep(el: HTMLElement | null): void {
  if (!el || prefersReducedMotion()) return;
  el.classList.remove("is-sweeping");
  void el.offsetWidth;
  el.classList.add("is-sweeping");
}

/** 声明式扫光状态钩子，适合直接挂在现有输入框/灵动岛外框，免增额外 DOM 包裹层。 */
export function useGlassSweep(durationMs = SWEEP_DURATION_MS): {
  readonly sweeping: boolean;
  readonly triggerSweep: () => void;
} {
  const [sweeping, setSweeping] = useState(false);
  const [sweepEpoch, setSweepEpoch] = useState(0);
  const rafRef = useRef<number | null>(null);

  useLayoutEffect(() => {
    return () => {
      if (rafRef.current !== null && typeof window !== "undefined") {
        window.cancelAnimationFrame(rafRef.current);
      }
    };
  }, []);

  useTimeout(
    () => {
      setSweeping(false);
    },
    sweeping ? durationMs : null,
    sweepEpoch,
  );

  const triggerSweep = useCallback(() => {
    if (prefersReducedMotion()) return;
    if (rafRef.current !== null && typeof window !== "undefined") {
      window.cancelAnimationFrame(rafRef.current);
    }

    setSweeping(false);
    rafRef.current = window.requestAnimationFrame(() => {
      rafRef.current = null;
      setSweepEpoch((n) => n + 1);
      setSweeping(true);
    });
  }, []);

  return { sweeping, triggerSweep };
}

export function GlassSweepOverlay({ className }: { className?: string }) {
  return (
    <div aria-hidden="true" className={cn("lg-sweep-overlay", className)} />
  );
}

export interface GlassSweepProps extends HTMLAttributes<HTMLDivElement> {
  /** 每次数值/键值变化即触发一次 650ms 镜面扫光（传 0 或 undefined 不触发）。 */
  trigger?: number | string | null;
  children?: ReactNode;
}

/** 带追光表面（`.lg-surface`）与单次扫光层（`.lg-sweep-overlay`）的通用容器。 */
export function GlassSweep({
  trigger,
  className,
  children,
  ...props
}: GlassSweepProps) {
  const { sweeping, triggerSweep } = useGlassSweep();
  const prevTriggerRef = useRef<number | string | null | undefined>(trigger);

  useLayoutEffect(() => {
    if (
      trigger !== undefined &&
      trigger !== null &&
      trigger !== 0 &&
      trigger !== prevTriggerRef.current
    ) {
      triggerSweep();
    }
    prevTriggerRef.current = trigger;
  }, [trigger, triggerSweep]);

  return (
    <div
      className={cn("lg-surface", sweeping && "is-sweeping", className)}
      {...props}
    >
      <GlassSweepOverlay />
      {children}
    </div>
  );
}

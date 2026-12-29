import { useCallback, useRef, useState, useSyncExternalStore } from "react";
import { useTimeout } from "@/hooks";

/**
 * 全站统一动效词汇表（与 `app/src/styles.css` 令牌 1:1 镜像）。
 *
 * 曲线与时长统一在此导出，避免各组件手写魔数导致全站体感分裂。
 */

/** 主进场 / 展开 / 滑动曲线（对齐 CSS `--ease-out`）。 */
export const EASE_OUT = [0.22, 1, 0.36, 1] as const;

/** 退场 / 收起曲线（对齐 CSS `--ease-in`）。 */
export const EASE_IN = [0.4, 0, 1, 1] as const;

/** 时长阶梯（毫秒，与 CSS `--dur-*` 一一对应）。 */
export const DURATION_MS = {
  instant: 100,
  fast: 150,
  normal: 200,
  slow: 260,
  exit: 150,
  collapse: 260,
} as const;

/** 时长阶梯（秒，供 `motion/react` 使用）。 */
export const DURATION_SECONDS = {
  instant: 0.1,
  fast: 0.15,
  normal: 0.2,
  slow: 0.26,
  exit: 0.15,
  collapse: 0.26,
} as const;

/** 标准进场时长（秒）。 */
export const ENTRANCE_SECONDS = DURATION_SECONDS.normal;

/** 标准退场时长（秒，退出快于进入）。 */
export const EXIT_SECONDS = DURATION_SECONDS.exit;

/** 弹簧状态：位置、速度与目标。重定向时只改 goal，x / v 原样保留。 */
export type SpringState = { x: number; v: number; goal: number };

/** 弹簧配置：刚度与阻尼（半隐式欧拉积分）。 */
export type SpringConfig = { stiffness: number; damping: number };

/** 弹簧落定阈值：位置与速度都低于阈值才算真正停稳。 */
export const SPRING_SETTLE_EPSILON = 0.002;

/** 创建一个停在 `goal` 的静止弹簧。 */
export function createSpring(goal = 0): SpringState {
  return { x: 0, v: 0, goal };
}

/**
 * 重定向弹簧目标：只换 `goal`，位置与速度连续（不重置、不跳变）。
 * 原地更新并返回同一个状态对象，供每帧零分配调用。
 */
export function retargetSpring(
  spring: SpringState,
  goal: number,
): SpringState {
  spring.goal = Number.isFinite(goal) ? goal : 0;
  return spring;
}

/**
 * 推进一帧半隐式欧拉弹簧。`goal` 可在任意帧改变，`x` / `v` 保持连续。
 * 非有限输入按 0 处理，`dt <= 0` 时状态不变。
 */
export function stepSpring(
  spring: SpringState,
  config: SpringConfig,
  dt: number,
): SpringState {
  const safeDt = Number.isFinite(dt) && dt > 0 ? dt : 0;
  const x = Number.isFinite(spring.x) ? spring.x : 0;
  const v = Number.isFinite(spring.v) ? spring.v : 0;
  const goal = Number.isFinite(spring.goal) ? spring.goal : 0;
  const stiffness = Number.isFinite(config.stiffness) ? config.stiffness : 0;
  const damping = Number.isFinite(config.damping) ? config.damping : 0;
  const nextV = v + (stiffness * (goal - x) - damping * v) * safeDt;
  spring.x = x + nextV * safeDt;
  spring.v = nextV;
  spring.goal = goal;
  return spring;
}

/**
 * 弹簧是否真正停稳：位置与速度同时低于阈值。
 * 欠阻尼弹簧第一次穿过目标时速度仍大，不会在这里被提前切断。
 */
export function springSettled(
  spring: SpringState,
  epsilon = SPRING_SETTLE_EPSILON,
): boolean {
  const safeEpsilon =
    Number.isFinite(epsilon) && epsilon > 0 ? epsilon : SPRING_SETTLE_EPSILON;
  return (
    Math.abs(spring.x - spring.goal) < safeEpsilon &&
    Math.abs(spring.v) < safeEpsilon * 10
  );
}

const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)";

let sharedReducedMotionSource: {
  from: typeof window.matchMedia;
  mql: MediaQueryList;
} | null = null;
const reducedMotionListeners = new Set<() => void>();
let activeReducedMotionMql: MediaQueryList | null = null;

const notifyReducedMotion = () => {
  for (const listener of reducedMotionListeners) listener();
};

function attachReducedMotionListener(mql: MediaQueryList) {
  if (typeof mql.addEventListener === "function") {
    mql.addEventListener("change", notifyReducedMotion);
    return;
  }
  mql.addListener?.(notifyReducedMotion);
}

function detachReducedMotionListener(mql: MediaQueryList) {
  if (typeof mql.removeEventListener === "function") {
    mql.removeEventListener("change", notifyReducedMotion);
    return;
  }
  mql.removeListener?.(notifyReducedMotion);
}

function getReducedMotionMql(): MediaQueryList | null {
  if (
    typeof window === "undefined" ||
    typeof window.matchMedia !== "function"
  ) {
    return null;
  }
  if (sharedReducedMotionSource?.from !== window.matchMedia) {
    sharedReducedMotionSource = {
      from: window.matchMedia,
      mql: window.matchMedia(REDUCED_MOTION_QUERY),
    };
  }
  return sharedReducedMotionSource.mql;
}

function subscribeReducedMotion(listener: () => void): () => void {
  const mql = getReducedMotionMql();
  if (mql && activeReducedMotionMql !== mql) {
    if (activeReducedMotionMql) {
      detachReducedMotionListener(activeReducedMotionMql);
    }
    activeReducedMotionMql = mql;
    if (reducedMotionListeners.size > 0) {
      attachReducedMotionListener(activeReducedMotionMql);
    }
  }
  const wasEmpty = reducedMotionListeners.size === 0;
  reducedMotionListeners.add(listener);
  if (wasEmpty && activeReducedMotionMql) {
    attachReducedMotionListener(activeReducedMotionMql);
  }
  return () => {
    reducedMotionListeners.delete(listener);
    if (reducedMotionListeners.size === 0 && activeReducedMotionMql) {
      detachReducedMotionListener(activeReducedMotionMql);
      activeReducedMotionMql = null;
    }
  };
}

function getReducedMotionSnapshot(): boolean {
  return Boolean(getReducedMotionMql()?.matches);
}

function getReducedMotionServerSnapshot(): boolean {
  return false;
}

/** 查询当前系统是否启用了「减少动态效果」。 */
export function prefersReducedMotion(): boolean {
  return getReducedMotionSnapshot();
}

/** 共享单例订阅 `prefers-reduced-motion: reduce`，避免全站重复挂载 `matchMedia` 监听。 */
export function useSharedReducedMotion(): boolean {
  return useSyncExternalStore(
    subscribeReducedMotion,
    getReducedMotionSnapshot,
    getReducedMotionServerSnapshot,
  );
}

/** 遵守 `prefers-reduced-motion` 的滚动行为，减少动态效果下自动退回 `auto`。 */
export function preferredScrollBehavior(
  preferred: ScrollBehavior = "smooth",
): ScrollBehavior {
  return prefersReducedMotion() ? "auto" : preferred;
}

/** 遵守 `prefers-reduced-motion` 的滚动定位，减少动态效果下自动退回 `auto`。 */
export function smoothScrollIntoView(
  el: Element | null | undefined,
  options?: ScrollIntoViewOptions,
): void {
  if (!el || typeof el.scrollIntoView !== "function") return;
  const behavior = preferredScrollBehavior(options?.behavior ?? "smooth");
  el.scrollIntoView({ block: "nearest", ...options, behavior });
}

/** 遵守 `prefers-reduced-motion` 的容器滚动，减少动态效果下自动退回 `auto`。 */
export function smoothScrollTo(
  el: Element | Window | null | undefined,
  options?: ScrollToOptions,
): void {
  if (!el || typeof el.scrollTo !== "function") return;
  const behavior = preferredScrollBehavior(options?.behavior ?? "smooth");
  el.scrollTo({ ...options, behavior });
}

/**
 * 保留上一个非空值，供 Dialog / Sheet / 抽屉在关闭退场期间继续渲染原内容，
 * 避免 `open={false}` 与数据置空同帧导致 150–160ms 退场动画途中内容瞬间塌陷。
 *
 * 使用 `useRef` 零 `setState` 保活，调用方传入每次渲染新派生的数组或对象也绝不会触发重渲循环。
 */
export function useRetainedValue<T>(
  value: T | null | undefined,
): T | null | undefined {
  const retainedRef = useRef<T | null | undefined>(value);
  if (value !== null && value !== undefined) {
    retainedRef.current = value;
  }
  return value ?? retainedRef.current;
}

/**
 * 兼顾「首次打开前懒挂载」与「关闭时完整播放退场动画」的挂载控制器：
 * - 初始 `open === false` 时 `mounted === false`（零挂载开销）；
 * - `open` 变 `true` 当帧立刻 `mounted === true`；
 * - `open` 变 `false` 后维持挂载，待 `onExited()`（可直连 Base UI `onOpenChangeComplete`）
 *   或兜底定时器触发后自动卸载（零裸 `useEffect`）。
 */
export function usePresenceMount(
  open: boolean,
  exitMs: number = DURATION_MS.exit,
): { mounted: boolean; onExited: () => void } {
  const [mounted, setMounted] = useState(open);
  if (open && !mounted) {
    setMounted(true);
  }

  const openRef = useRef(open);
  openRef.current = open;

  const onExited = useCallback(() => {
    if (!openRef.current) {
      setMounted(false);
    }
  }, []);

  const fallbackDelay =
    !open && mounted ? (prefersReducedMotion() ? 0 : exitMs + 40) : null;

  useTimeout(onExited, fallbackDelay, open);

  return { mounted, onExited };
}

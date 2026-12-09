import { isPageVisible, subscribePageVisibility } from "@/lib/page-visibility";

export type VisibilityClockStatus = {
  subscribers: number;
  running: boolean;
};

export type VisibilityClockOptions = {
  /** 定时轮询周期（毫秒）。 */
  intervalMs: number;
  /** 读取当前快照值；默认每次动态调用 `Date.now()`。 */
  readValue?: () => number;
  /** 为 true 时仅在快照值变化时通知订阅者（适合秒级边界轮询）。 */
  notifyOnlyOnChange?: boolean;
  /**
   * 可选追赶阈值（毫秒）：当已有订阅者且新订阅者加入时，若页面可见且快照落后达到该阈值，
   * 立即执行一次 tick 推进快照并通知已有订阅者。
   */
  catchUpAfterMs?: number;
};

export type VisibilityClock = {
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => number;
  syncSnapshot: () => number;
  status: () => VisibilityClockStatus;
  reset: () => void;
};

/**
 * 可见性感知的共享定时时钟工厂：
 * - 第一个订阅者加入时绑定 `visibilitychange` 并在页面可见时启动 `setInterval`；
 * - 页面隐藏时自动暂停定时器，切回前台时立即 tick 并恢复；
 * - 最后一个订阅者离开时清理定时器与可见性监听。
 */
export function createVisibilityClock(
  options: VisibilityClockOptions,
): VisibilityClock {
  const { intervalMs, notifyOnlyOnChange = false, catchUpAfterMs } = options;
  const readValue = options.readValue ?? (() => Date.now());

  const listeners = new Set<() => void>();
  let snapshot = readValue();
  let timer: ReturnType<typeof setInterval> | undefined;
  let unbindVisibility: (() => void) | null = null;

  function tickWith(next: number): void {
    if (notifyOnlyOnChange && next === snapshot) return;
    snapshot = next;
    for (const listener of [...listeners]) listener();
  }

  function tick(): void {
    tickWith(readValue());
  }

  function stopTimer(): void {
    if (timer !== undefined) {
      clearInterval(timer);
      timer = undefined;
    }
  }

  function startTimer(): void {
    if (timer !== undefined || listeners.size === 0 || !isPageVisible()) return;
    snapshot = readValue();
    timer = setInterval(() => {
      if (!isPageVisible()) {
        stopTimer();
        return;
      }
      tick();
    }, intervalMs);
  }

  function onVisibilityChange(): void {
    if (!isPageVisible()) {
      stopTimer();
      return;
    }
    if (listeners.size === 0) return;
    tick();
    startTimer();
  }

  function teardownVisibilityListener(): void {
    unbindVisibility?.();
    unbindVisibility = null;
  }

  function subscribe(listener: () => void): () => void {
    const hadListeners = listeners.size > 0;
    if (catchUpAfterMs !== undefined && hadListeners && isPageVisible()) {
      const current = readValue();
      if (current - snapshot >= catchUpAfterMs) {
        tickWith(current);
      }
    }
    listeners.add(listener);
    unbindVisibility ??= subscribePageVisibility(onVisibilityChange);
    if (isPageVisible()) {
      startTimer();
    }
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) {
        stopTimer();
        teardownVisibilityListener();
      }
    };
  }

  function getSnapshot(): number {
    return snapshot;
  }

  function syncSnapshot(): number {
    const next = readValue();
    if (next !== snapshot) snapshot = next;
    return snapshot;
  }

  function status(): VisibilityClockStatus {
    return {
      subscribers: listeners.size,
      running: timer !== undefined,
    };
  }

  function reset(): void {
    stopTimer();
    teardownVisibilityListener();
    listeners.clear();
    snapshot = readValue();
  }

  return {
    subscribe,
    getSnapshot,
    syncSnapshot,
    status,
    reset,
  };
}

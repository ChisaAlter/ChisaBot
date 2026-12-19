import { recordRoutePreload } from "./metrics";

export type NavigationPreloader = (() => Promise<unknown>) | (() => void);

export type PreloadNavigationOptions = {
  /** `requestIdleCallback` fallback timeout in milliseconds (defaults to 1000). */
  timeoutMs?: number;
  /**
   * Optional telemetry hook reserved for opt-in perf instrumentation (M7).
   * Invoked once right before the idle preloader batch starts executing.
   */
  onPreloadStart?: (count: number) => void;
};

type NetworkInformationLike = {
  saveData?: boolean;
};

function isSaveDataEnabled(): boolean {
  if (typeof navigator === "undefined") return false;
  const connection = (
    navigator as Navigator & { connection?: NetworkInformationLike }
  ).connection;
  return connection?.saveData === true;
}

/**
 * Wait for two animation frames (so first paint finishes) before scheduling
 * work via `requestIdleCallback`, falling back to `setTimeout(fn, 0)` when
 * `requestIdleCallback` is unavailable. Returns a cleanup function cancelling
 * every pending rAF, idle callback, or timeout handle.
 */
export function scheduleAfterPaintIdle(
  callback: () => void,
  timeoutMs = 1000,
): () => void {
  let cancelled = false;
  let raf1: number | null = null;
  let raf2: number | null = null;
  let idleId: number | null = null;
  let timeoutId: ReturnType<typeof setTimeout> | undefined;

  const run = () => {
    if (cancelled) return;
    callback();
  };

  const scheduleIdle = () => {
    if (cancelled) return;
    if (typeof requestIdleCallback === "function") {
      idleId = requestIdleCallback(
        () => {
          idleId = null;
          run();
        },
        { timeout: timeoutMs },
      );
      return;
    }
    timeoutId = setTimeout(() => {
      timeoutId = undefined;
      run();
    }, 0);
  };

  if (typeof requestAnimationFrame === "function") {
    raf1 = requestAnimationFrame(() => {
      raf1 = null;
      if (cancelled) return;
      raf2 = requestAnimationFrame(() => {
        raf2 = null;
        scheduleIdle();
      });
    });
  } else {
    scheduleIdle();
  }

  return () => {
    cancelled = true;
    if (raf1 !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(raf1);
      raf1 = null;
    }
    if (raf2 !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(raf2);
      raf2 = null;
    }
    if (idleId !== null && typeof cancelIdleCallback === "function") {
      cancelIdleCallback(idleId);
      idleId = null;
    }
    if (timeoutId !== undefined) {
      clearTimeout(timeoutId);
      timeoutId = undefined;
    }
  };
}

/**
 * Speculatively warm navigation chunks and routes once first paint completes
 * and the browser is idle (`rAF -> rAF -> requestIdleCallback({ timeout: 1000 })`,
 * falling back to `setTimeout(fn, 0)`).
 *
 * Skips warmup when `navigator.connection?.saveData === true` and swallows
 * individual preloader throws/rejections so one failed chunk never breaks
 * on-demand navigation.
 */
export function preloadNavigationWhenIdle(
  preloaders: readonly NavigationPreloader[],
  options: PreloadNavigationOptions = {},
): () => void {
  if (preloaders.length === 0 || isSaveDataEnabled()) {
    return () => {};
  }
  const { timeoutMs = 1000, onPreloadStart } = options;
  return scheduleAfterPaintIdle(() => {
    if (isSaveDataEnabled()) return;
    recordRoutePreload(preloaders.length);
    onPreloadStart?.(preloaders.length);
    for (const preload of preloaders) {
      try {
        const result = preload();
        if (result && typeof result.then === "function") {
          void Promise.resolve(result).catch(() => undefined);
        }
      } catch {
        // Ignore individual warmup errors so remaining preloaders still execute.
      }
    }
  }, timeoutMs);
}

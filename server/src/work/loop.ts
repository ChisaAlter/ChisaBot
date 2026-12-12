/**
 * Running something over and over, one at a time.
 *
 * A `setInterval` fires on the clock whether or not the last run has finished, which is right for
 * housekeeping that takes milliseconds and wrong for anything that takes a turn. The sweep this was
 * written for claims work with `for update skip locked`, so overlapping runs do not contend over the
 * same row: they each take a DIFFERENT batch, which is the worse failure. One delivery may run for
 * its whole deadline, and a two-second interval starts a hundred and fifty more sweeps while it
 * does, each claiming another batch and starting its own agent runs. The concurrency has no bound
 * but the backlog.
 *
 * So the next run is scheduled when the last one ends, and the gap is measured from the end rather
 * than from the start. An idle deployment also stops paying for a claim every two seconds.
 */
export type Repeating = {
  /** Stop scheduling. A run already in flight is left to finish. */
  stop: () => void;
};

export type WakeableRepeating = Repeating & {
  /** Reset backoff and schedule an immediate pass (or coalesce if a pass is in flight). */
  wake: () => void;
};

export type BackoffTimer = {
  unref?: () => void;
};

export type RepeatWithBackoffOptions<
  T extends BackoffTimer = ReturnType<typeof setTimeout>,
> = {
  delaysMs: readonly number[];
  run: () => Promise<boolean>;
  initialDelayMs?: number;
  fallbackDelayMs?: number;
  onError?: (error: unknown) => void;
  schedule?: (fn: () => void, delayMs: number) => T;
  cancel?: (timer: T) => void;
};

export function repeatAfterEach(
  work: () => Promise<void>,
  everyMs: number,
  /**
   * The timer, so a test can drive this without waiting in real time.
   *
   * Defaulted rather than required: every caller in this deployment wants the real one, and a seam
   * nobody uses in production is a seam that can be wrong without anybody noticing.
   */
  schedule: (
    run: () => void,
    ms: number,
  ) => { unref?: () => void } = setTimeout,
): Repeating {
  let stopped = false;
  const next = () => {
    if (stopped) return;
    const timer = schedule(() => {
      if (stopped) return;
      /*
       * Both outcomes schedule the next run, and the failure is swallowed HERE rather than left to
       * `finally`.
       *
       * A loop that stopped the first time the database blinked would stay stopped until somebody
       * restarted the pod, silently. But `finally` re-raises what it caught, so `void work().finally`
       * keeps looping and leaves an unhandled rejection behind every failed run — which on Bun ends
       * the process by default, turning a blink into a crash loop.
       *
       * Swallowed rather than reported because the caller is the one that knows what a failure
       * means: `sweep` already logs its own. A caller that wants this to be loud should say so in
       * `work` rather than throwing past it.
       */
      void work().then(next, next);
    }, everyMs);
    // Unref'd where the timer supports it, so this never holds the process open on its own. A pod
    // draining should drain.
    timer.unref?.();
  };
  next();
  return {
    stop: () => {
      stopped = true;
    },
  };
}

/**
 * Serial repeating loop with adaptive backoff and wake coalescing.
 *
 * Only one `run()` pass executes at a time. Returning `true` (busy) resets the backoff delay to
 * `delaysMs[0]`; returning `false` (idle) or throwing advances through `delaysMs` up to its last
 * entry. Calling `wake()` resets backoff and schedules an immediate `0` ms pass when idle, or
 * coalesces into a single `0` ms reschedule once the in-flight pass completes.
 */
export function repeatWithBackoff<
  T extends BackoffTimer = ReturnType<typeof setTimeout>,
>(options: RepeatWithBackoffOptions<T>): WakeableRepeating {
  const { delaysMs, run, onError } = options;
  const fallbackDelayMs = options.fallbackDelayMs ?? delaysMs[0] ?? 1_000;
  const initialDelayMs =
    options.initialDelayMs ?? delaysMs[0] ?? fallbackDelayMs;
  const scheduleTimer: (fn: () => void, delayMs: number) => T =
    options.schedule ??
    ((fn, delayMs) => setTimeout(fn, delayMs) as unknown as T);
  const cancelTimer: (timer: T) => void =
    options.cancel ??
    ((timer) => {
      clearTimeout(timer as unknown as ReturnType<typeof setTimeout>);
    });

  let stopped = false;
  let runningPass = false;
  let pendingWake = false;
  let backoffIndex = 0;
  let nextTimer: T | null = null;

  const schedule = (delayMs: number) => {
    if (stopped) return;
    if (nextTimer !== null) cancelTimer(nextTimer);
    nextTimer = scheduleTimer(() => {
      nextTimer = null;
      void step();
    }, delayMs);
    nextTimer.unref?.();
  };

  const step = async () => {
    if (stopped || runningPass) return;
    runningPass = true;
    pendingWake = false;
    let busy = false;
    try {
      busy = await run();
    } catch (error) {
      onError?.(error);
    } finally {
      runningPass = false;
    }
    if (stopped) return;
    if (pendingWake) {
      backoffIndex = 0;
      schedule(0);
      return;
    }
    backoffIndex = busy
      ? 0
      : Math.min(backoffIndex + 1, Math.max(0, delaysMs.length - 1));
    schedule(delaysMs[backoffIndex] ?? fallbackDelayMs);
  };

  schedule(initialDelayMs);

  return {
    wake: () => {
      if (stopped) return;
      backoffIndex = 0;
      if (runningPass) {
        pendingWake = true;
      } else {
        schedule(0);
      }
    },
    stop: () => {
      stopped = true;
      if (nextTimer !== null) cancelTimer(nextTimer);
      nextTimer = null;
    },
  };
}

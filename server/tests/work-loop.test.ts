import { describe, expect, test } from "bun:test";
import { repeatAfterEach, repeatWithBackoff } from "../src/work/loop";

type FakeTimer = {
  id: number;
  delayMs: number;
  fn: () => void;
  cancelled: boolean;
  unrefCalls: number;
  unref: () => void;
};

function createFakeTimers() {
  let nextId = 1;
  const scheduled: FakeTimer[] = [];
  const active = new Set<FakeTimer>();

  const schedule = (fn: () => void, delayMs: number): FakeTimer => {
    const timer: FakeTimer = {
      id: nextId++,
      delayMs,
      fn,
      cancelled: false,
      unrefCalls: 0,
      unref() {
        timer.unrefCalls += 1;
      },
    };
    scheduled.push(timer);
    active.add(timer);
    return timer;
  };

  const cancel = (timer: FakeTimer) => {
    timer.cancelled = true;
    active.delete(timer);
  };

  const fireLatest = () => {
    const timers = [...active];
    if (timers.length === 0) {
      throw new Error("No active timer to fire");
    }
    const timer = timers[timers.length - 1];
    if (!timer) throw new Error("No active timer to fire");
    active.delete(timer);
    timer.fn();
    return timer;
  };

  return { scheduled, active, schedule, cancel, fireLatest };
}

async function flushMicrotasks(rounds = 4) {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

function createDeferred() {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe("repeatWithBackoff", () => {
  test("schedules initialDelayMs, progresses backoff when idle, clamps at last delay, and calls unref()", async () => {
    const timers = createFakeTimers();
    let runs = 0;

    const loop = repeatWithBackoff({
      delaysMs: [1_000, 2_000, 5_000],
      initialDelayMs: 500,
      run: async () => {
        runs += 1;
        return false;
      },
      schedule: timers.schedule,
      cancel: timers.cancel,
    });

    expect(timers.scheduled.map((t) => t.delayMs)).toEqual([500]);
    expect(timers.scheduled[0]?.unrefCalls).toBe(1);

    // 1st pass (idle): backoffIndex 0 -> 1 (2_000)
    timers.fireLatest();
    await flushMicrotasks();
    expect(runs).toBe(1);
    expect(timers.scheduled.map((t) => t.delayMs)).toEqual([500, 2_000]);

    // 2nd pass (idle): backoffIndex 1 -> 2 (5_000)
    timers.fireLatest();
    await flushMicrotasks();
    expect(runs).toBe(2);
    expect(timers.scheduled.map((t) => t.delayMs)).toEqual([500, 2_000, 5_000]);

    // 3rd pass (idle): backoffIndex stays clamped at 2 (5_000)
    timers.fireLatest();
    await flushMicrotasks();
    expect(runs).toBe(3);
    expect(timers.scheduled.map((t) => t.delayMs)).toEqual([
      500, 2_000, 5_000, 5_000,
    ]);

    for (const timer of timers.scheduled) {
      expect(timer.unrefCalls).toBe(1);
    }

    loop.stop();
    expect(timers.active.size).toBe(0);
  });

  test("supports initialDelayMs of 0 and defaults initialDelayMs to delaysMs[0]", () => {
    const zeroTimers = createFakeTimers();
    const zeroLoop = repeatWithBackoff({
      delaysMs: [5_000, 15_000],
      initialDelayMs: 0,
      run: async () => false,
      schedule: zeroTimers.schedule,
      cancel: zeroTimers.cancel,
    });
    expect(zeroTimers.scheduled.map((t) => t.delayMs)).toEqual([0]);
    zeroLoop.stop();

    const defaultTimers = createFakeTimers();
    const defaultLoop = repeatWithBackoff({
      delaysMs: [1_000, 2_000],
      run: async () => false,
      schedule: defaultTimers.schedule,
      cancel: defaultTimers.cancel,
    });
    expect(defaultTimers.scheduled.map((t) => t.delayMs)).toEqual([1_000]);
    defaultLoop.stop();
  });

  test("falls back to fallbackDelayMs when delaysMs is empty", async () => {
    const timers = createFakeTimers();
    const loop = repeatWithBackoff({
      delaysMs: [],
      fallbackDelayMs: 3_500,
      run: async () => false,
      schedule: timers.schedule,
      cancel: timers.cancel,
    });

    expect(timers.scheduled.map((t) => t.delayMs)).toEqual([3_500]);
    timers.fireLatest();
    await flushMicrotasks();
    expect(timers.scheduled.map((t) => t.delayMs)).toEqual([3_500, 3_500]);
    loop.stop();
  });

  test("resets backoffIndex to 0 when run() returns true (busy)", async () => {
    const timers = createFakeTimers();
    const outcomes = [false, false, true, false];
    let idx = 0;

    const loop = repeatWithBackoff({
      delaysMs: [1_000, 2_000, 5_000],
      run: async () => outcomes[idx++] ?? false,
      schedule: timers.schedule,
      cancel: timers.cancel,
    });

    // initial: 1_000
    // pass 1 (false): 2_000
    timers.fireLatest();
    await flushMicrotasks();
    // pass 2 (false): 5_000
    timers.fireLatest();
    await flushMicrotasks();
    // pass 3 (true): resets to 1_000
    timers.fireLatest();
    await flushMicrotasks();
    // pass 4 (false): advances from 0 -> 1 (2_000)
    timers.fireLatest();
    await flushMicrotasks();

    expect(timers.scheduled.map((t) => t.delayMs)).toEqual([
      1_000, 2_000, 5_000, 1_000, 2_000,
    ]);
    loop.stop();
  });

  test("idle wake() cancels pending timer, resets backoff, and schedules 0 ms immediately", async () => {
    const timers = createFakeTimers();
    const loop = repeatWithBackoff({
      delaysMs: [1_000, 2_000, 5_000],
      run: async () => false,
      schedule: timers.schedule,
      cancel: timers.cancel,
    });

    // Advance backoff to 5_000
    timers.fireLatest();
    await flushMicrotasks();
    timers.fireLatest();
    await flushMicrotasks();

    const pendingBeforeWake = timers.scheduled[timers.scheduled.length - 1];
    expect(pendingBeforeWake?.delayMs).toBe(5_000);
    expect(pendingBeforeWake?.cancelled).toBe(false);

    // Idle wake cancels the 5_000 timer and schedules 0 ms
    loop.wake();
    expect(pendingBeforeWake?.cancelled).toBe(true);
    expect(timers.active.size).toBe(1);
    expect(timers.scheduled[timers.scheduled.length - 1]?.delayMs).toBe(0);

    // After woken idle pass completes, backoff advances from reset 0 -> 1 (2_000)
    timers.fireLatest();
    await flushMicrotasks();
    expect(timers.scheduled[timers.scheduled.length - 1]?.delayMs).toBe(2_000);

    loop.stop();
  });

  test("coalesces multiple in-flight wake() calls into a single 0 ms reschedule without re-entering run()", async () => {
    const timers = createFakeTimers();
    let activeRuns = 0;
    let maxConcurrentRuns = 0;
    let totalRuns = 0;
    const firstPass = createDeferred();

    const loop = repeatWithBackoff({
      delaysMs: [1_000, 2_000, 5_000],
      run: async () => {
        totalRuns += 1;
        activeRuns += 1;
        maxConcurrentRuns = Math.max(maxConcurrentRuns, activeRuns);
        try {
          if (totalRuns === 1) {
            await firstPass.promise;
          }
          return false;
        } finally {
          activeRuns -= 1;
        }
      },
      schedule: timers.schedule,
      cancel: timers.cancel,
    });

    // Start first pass
    timers.fireLatest();
    expect(totalRuns).toBe(1);
    expect(timers.active.size).toBe(0);

    // Multiple wake() calls while first pass is running
    loop.wake();
    loop.wake();
    loop.wake();

    // No timer scheduled yet and no re-entrant run started
    expect(timers.active.size).toBe(0);
    expect(totalRuns).toBe(1);

    // Finish first pass -> schedules single 0 ms timer
    firstPass.resolve();
    await flushMicrotasks();
    expect(timers.active.size).toBe(1);
    expect(timers.scheduled.map((t) => t.delayMs)).toEqual([1_000, 0]);

    // Fire the coalesced 0 ms pass
    timers.fireLatest();
    await flushMicrotasks();
    expect(totalRuns).toBe(2);
    expect(maxConcurrentRuns).toBe(1);
    // Idle pass after pendingWake reset advances 0 -> 1 (2_000)
    expect(timers.scheduled.map((t) => t.delayMs)).toEqual([1_000, 0, 2_000]);

    loop.stop();
  });

  test("guards against re-entrant timer callbacks while a pass is active", async () => {
    const timers = createFakeTimers();
    let totalRuns = 0;
    const pass = createDeferred();

    const loop = repeatWithBackoff({
      delaysMs: [1_000, 2_000],
      run: async () => {
        totalRuns += 1;
        await pass.promise;
        return false;
      },
      schedule: timers.schedule,
      cancel: timers.cancel,
    });

    const firstTimer = timers.fireLatest();
    expect(totalRuns).toBe(1);

    // Invoking the callback again while in-flight must be ignored
    firstTimer.fn();
    expect(totalRuns).toBe(1);

    pass.resolve();
    await flushMicrotasks();
    loop.stop();
  });

  test("recovers from run() errors, calls onError, and advances backoff", async () => {
    const timers = createFakeTimers();
    const errors: unknown[] = [];
    let attempt = 0;

    const loop = repeatWithBackoff({
      delaysMs: [1_000, 2_000, 5_000],
      run: async () => {
        attempt += 1;
        if (attempt === 1) throw new Error("transient failure");
        return true;
      },
      onError: (error) => errors.push(error),
      schedule: timers.schedule,
      cancel: timers.cancel,
    });

    // Pass 1 throws -> onError called, backoff advances 0 -> 1 (2_000)
    timers.fireLatest();
    await flushMicrotasks();
    expect(errors).toHaveLength(1);
    expect(errors[0]).toBeInstanceOf(Error);
    expect((errors[0] as Error).message).toBe("transient failure");
    expect(timers.scheduled.map((t) => t.delayMs)).toEqual([1_000, 2_000]);

    // Pass 2 succeeds (busy) -> backoff resets to 0 (1_000)
    timers.fireLatest();
    await flushMicrotasks();
    expect(timers.scheduled.map((t) => t.delayMs)).toEqual([
      1_000, 2_000, 1_000,
    ]);

    loop.stop();
  });

  test("silently recovers from run() errors when onError is omitted", async () => {
    const timers = createFakeTimers();
    const loop = repeatWithBackoff({
      delaysMs: [1_000, 2_000],
      run: async () => {
        throw new Error("ignored error");
      },
      schedule: timers.schedule,
      cancel: timers.cancel,
    });

    timers.fireLatest();
    await flushMicrotasks();
    expect(timers.scheduled.map((t) => t.delayMs)).toEqual([1_000, 2_000]);

    loop.stop();
  });

  test("stop() cancels pending timers, ignores wake(), and suppresses post-flight rescheduling", async () => {
    const timers = createFakeTimers();

    const loop = repeatWithBackoff({
      delaysMs: [1_000, 2_000],
      run: async () => true,
      schedule: timers.schedule,
      cancel: timers.cancel,
    });

    // Stop before first pass fires -> cancels pending timer
    const firstTimer = timers.scheduled[0];
    expect(firstTimer?.cancelled).toBe(false);
    loop.stop();
    expect(firstTimer?.cancelled).toBe(true);
    expect(timers.active.size).toBe(0);

    // wake() after stop() is a no-op
    loop.wake();
    expect(timers.scheduled).toHaveLength(1);
    expect(timers.active.size).toBe(0);

    // Now test stop() while a pass is in flight
    const timers2 = createFakeTimers();
    const pass2 = createDeferred();
    const loop2 = repeatWithBackoff({
      delaysMs: [1_000, 2_000],
      run: async () => {
        await pass2.promise;
        return true;
      },
      schedule: timers2.schedule,
      cancel: timers2.cancel,
    });

    timers2.fireLatest();
    loop2.wake();
    loop2.stop();
    pass2.resolve();
    await flushMicrotasks();

    expect(timers2.scheduled).toHaveLength(1);
    expect(timers2.active.size).toBe(0);
  });
});

describe("repeatAfterEach", () => {
  test("remains unchanged for fixed-interval serial scheduling", async () => {
    const timers = createFakeTimers();
    let count = 0;

    const loop = repeatAfterEach(
      async () => {
        count += 1;
      },
      250,
      timers.schedule,
    );

    expect(timers.scheduled.map((t) => t.delayMs)).toEqual([250]);
    expect(timers.scheduled[0]?.unrefCalls).toBe(1);

    timers.fireLatest();
    await flushMicrotasks();
    expect(count).toBe(1);
    expect(timers.scheduled.map((t) => t.delayMs)).toEqual([250, 250]);

    loop.stop();
    timers.fireLatest();
    await flushMicrotasks();
    expect(count).toBe(1);
  });
});

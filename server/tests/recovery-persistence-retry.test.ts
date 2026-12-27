import { describe, expect, test } from "bun:test";
import {
  createRecoveryPersistenceRetry,
  RECOVERY_RETRY_INITIAL_MS,
  RECOVERY_RETRY_MAX_MS,
} from "../src/conversations/recovery-persistence-retry";

/** 假时钟：record 每次 schedule 的 (delayMs, fn)，由测试手动推进。 */
function fakeClock() {
  const scheduled: Array<{ delayMs: number; fn: () => void }> = [];
  return {
    scheduled,
    schedule: (fn: () => void, delayMs: number) => {
      scheduled.push({ delayMs, fn });
      return 0 as unknown as ReturnType<typeof setTimeout>;
    },
    /** 推进最早排入的一次重试；回调里排入的下一次保留在队列尾部。 */
    fireNext() {
      const next = scheduled.shift();
      if (!next) throw new Error("no scheduled retry");
      next.fn();
    },
    /** 当前在队（按 delayMs 排序后的）全部 delay，供断言退避序列。 */
    pendingDelays() {
      return scheduled.map((s) => s.delayMs);
    },
  };
}

describe("recovery-persistence-retry", () => {
  test("succeeds on first attempt: no retry scheduled, no pending entry", async () => {
    const clock = fakeClock();
    const retry = createRecoveryPersistenceRetry({ schedule: clock.schedule });
    let calls = 0;
    await retry.persistUntilSaved({
      key: "a:run-1",
      action: "settle-interrupted",
      runId: "run-1",
      run: async () => {
        calls += 1;
      },
    });
    expect(calls).toBe(1);
    expect(clock.scheduled).toHaveLength(0);
    expect(retry.pendingCount()).toBe(0);
  });

  test("retries with doubling backoff starting at 2s capped at 60s until the save succeeds", async () => {
    const clock = fakeClock();
    const retry = createRecoveryPersistenceRetry({ schedule: clock.schedule });
    expect(RECOVERY_RETRY_INITIAL_MS).toBe(2_000);
    expect(RECOVERY_RETRY_MAX_MS).toBe(60_000);

    let calls = 0;
    const failUntil = 6; // 前 6 次都失败，第 7 次成功
    await retry.persistUntilSaved({
      key: "settle-interrupted:run-2",
      action: "settle-interrupted",
      runId: "run-2",
      run: async () => {
        calls += 1;
        if (calls <= failUntil) throw new Error("database is locked");
      },
    });
    // 首次尝试失败 → 第一次重试排 2s
    expect(calls).toBe(1);
    expect(clock.pendingDelays()).toEqual([2_000]);

    // 依次推进失败的重试，验证每次新排的 delay 是上一次的两倍直到 60s 封顶。
    const seen: number[] = [2_000];
    for (let i = 0; i < failUntil - 1; i++) {
      clock.fireNext();
      await new Promise((r) => setTimeout(r, 0));
      const delays = clock.pendingDelays();
      expect(delays).toHaveLength(1);
      seen.push(delays[0] as number);
    }
    expect(seen).toEqual([2_000, 4_000, 8_000, 16_000, 32_000, 60_000]);

    // 最后一次重试成功
    clock.fireNext();
    await new Promise((r) => setTimeout(r, 0));
    expect(calls).toBe(failUntil + 1);
    expect(retry.pendingCount()).toBe(0);
    // 成功后不再排新的重试
    expect(clock.scheduled).toHaveLength(0);
  });

  test("backoff never exceeds the 60s cap even after many failures", async () => {
    const clock = fakeClock();
    const retry = createRecoveryPersistenceRetry({ schedule: clock.schedule });
    await retry.persistUntilSaved({
      key: "close-interrupted-run:run-3",
      action: "close-interrupted-run",
      runId: "run-3",
      run: async () => {
        throw new Error("still locked");
      },
    });
    // 推进 10 次重试，收集每次新排的 delay，验证序列到 60s 后封顶不再翻倍
    const seen: number[] = [...clock.pendingDelays()];
    for (let i = 0; i < 10; i++) {
      clock.fireNext();
      await new Promise((r) => setTimeout(r, 0));
      const delays = clock.pendingDelays();
      expect(delays).toHaveLength(1);
      seen.push(delays[0] as number);
    }
    expect(seen.slice(0, 6)).toEqual([
      2_000, 4_000, 8_000, 16_000, 32_000, 60_000,
    ]);
    for (const d of seen.slice(6)) {
      expect(d).toBe(60_000);
    }
    // 一直失败一直排，不会永久卡住
    expect(retry.pendingCount()).toBe(1);
  });

  test("same key does not queue a duplicate retry while one is already pending", async () => {
    const clock = fakeClock();
    const retry = createRecoveryPersistenceRetry({ schedule: clock.schedule });
    let calls = 0;
    const run = async () => {
      calls += 1;
      throw new Error("locked");
    };
    await retry.persistUntilSaved({
      key: "journal-interrupted:run-4",
      action: "journal-interrupted",
      runId: "run-4",
      run,
    });
    expect(clock.scheduled).toHaveLength(1);
    // 同一 key 再次请求：复用排队中的重试，不重复排
    await retry.persistUntilSaved({
      key: "journal-interrupted:run-4",
      action: "journal-interrupted",
      runId: "run-4",
      run,
    });
    expect(clock.scheduled).toHaveLength(1);
    expect(retry.pendingCount()).toBe(1);
    expect(calls).toBe(1);
  });

  test("different keys retry independently", async () => {
    const clock = fakeClock();
    const retry = createRecoveryPersistenceRetry({ schedule: clock.schedule });
    const outcomes: Record<string, number> = { a: 0, b: 0 };
    await retry.persistUntilSaved({
      key: "x:run-5",
      action: "a",
      run: async () => {
        outcomes.a += 1;
        throw new Error("locked");
      },
    });
    await retry.persistUntilSaved({
      key: "y:run-5",
      action: "b",
      run: async () => {
        outcomes.b += 1;
      },
    });
    // b 一次成功不排队；a 排了重试
    expect(retry.pendingCount()).toBe(1);
    expect(clock.scheduled).toHaveLength(1);
  });
});

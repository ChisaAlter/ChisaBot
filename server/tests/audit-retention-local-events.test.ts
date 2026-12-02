import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import {
  DEFAULT_LOCAL_EVENT_RETENTION_DAYS,
  DEFAULT_LOCAL_EVENT_RETENTION_KEEP_RUNS,
  LOCAL_EVENTS_SWEEP_LOCK,
  type LocalEventsThreadSweepResult,
  startRetentionSweeps,
  sweepLocalEvents,
} from "../src/audit-retention";

describe("sweepLocalEvents (CB-031 two-phase timestamp materialization & safe pruning)", () => {
  test("rejects non-positive or non-integer retentionDays or keepRuns without opening a connection", async () => {
    let opened = 0;
    for (const days of [0, -5, 1.5, Number.NaN]) {
      const result = await sweepLocalEvents("postgres://unused", days, {
        connect: () => {
          opened += 1;
          throw new Error("should not connect");
        },
      });
      expect(result).toEqual({ deleted: null });
    }
    for (const keepRuns of [0, -1, 2.5, Number.NaN]) {
      const result = await sweepLocalEvents("postgres://unused", 14, {
        keepRuns,
        connect: () => {
          opened += 1;
          throw new Error("should not connect");
        },
      });
      expect(result).toEqual({ deleted: null });
    }
    expect(opened).toBe(0);
    expect(DEFAULT_LOCAL_EVENT_RETENTION_DAYS).toBe(14);
    expect(DEFAULT_LOCAL_EVENT_RETENTION_KEEP_RUNS).toBe(2);
  });

  test("returns deleted: null and releases connection when advisory lock is held elsewhere", async () => {
    let ended = 0;
    let listed = 0;
    const seenLockIds: number[] = [];
    const result = await sweepLocalEvents("postgres://unused", 14, {
      connect: () => ({
        async tryAdvisoryLock(lockId) {
          seenLockIds.push(lockId);
          return false;
        },
        async listCandidateThreads() {
          listed += 1;
          return [];
        },
        async sweepThreadBatch() {
          throw new Error("must not sweep when lock not held");
        },
        async end() {
          ended += 1;
        },
      }),
    });
    expect(result).toEqual({ deleted: null });
    expect(seenLockIds).toEqual([LOCAL_EVENTS_SWEEP_LOCK]);
    expect(listed).toBe(0);
    expect(ended).toBe(1);
  });

  test("paginates candidate threads, drains multi-batch threads, tracks materialized timestamps & skipped threads, and closes connection", async () => {
    let ended = 0;
    const listCalls: Array<{
      retentionDays: number;
      keepRuns: number;
      afterThreadId: string | null;
      limit: number;
    }> = [];
    const sweepCalls: Array<{
      threadId: string;
      retentionDays: number;
      keepRuns: number;
      batchSize: number;
    }> = [];
    const perThreadOutcomes = new Map<string, LocalEventsThreadSweepResult[]>([
      [
        "t1",
        [
          { deleted: 50, materializedTimestamps: 3 },
          { deleted: 12, materializedTimestamps: 0 },
        ],
      ],
      [
        "t2",
        [
          {
            deleted: 0,
            materializedTimestamps: 0,
            skippedReason: "active_local_run",
          },
        ],
      ],
      ["t3", [{ deleted: 20, materializedTimestamps: 1 }]],
    ]);

    const result = await sweepLocalEvents("postgres://unused", 14, {
      keepRuns: 3,
      batchSize: 50,
      maxThreads: 10,
      maxBatches: 20,
      connect: () => ({
        async tryAdvisoryLock() {
          return true;
        },
        async listCandidateThreads(params) {
          listCalls.push(params);
          if (params.afterThreadId === null) return ["t1", "t2", "t3"];
          return [];
        },
        async sweepThreadBatch(params) {
          sweepCalls.push(params);
          return (
            perThreadOutcomes.get(params.threadId)?.shift() ?? {
              deleted: 0,
              materializedTimestamps: 0,
            }
          );
        },
        async end() {
          ended += 1;
        },
      }),
    });

    expect(result).toEqual({
      deleted: 82,
      materializedTimestamps: 4,
      scannedThreads: 3,
      skippedThreads: 1,
    });
    expect(listCalls).toEqual([
      { retentionDays: 14, keepRuns: 3, afterThreadId: null, limit: 10 },
    ]);
    expect(sweepCalls).toEqual([
      { threadId: "t1", retentionDays: 14, keepRuns: 3, batchSize: 50 },
      { threadId: "t1", retentionDays: 14, keepRuns: 3, batchSize: 50 },
      { threadId: "t2", retentionDays: 14, keepRuns: 3, batchSize: 50 },
      { threadId: "t3", retentionDays: 14, keepRuns: 3, batchSize: 50 },
    ]);
    expect(ended).toBe(1);
  });

  test("caps iterations at maxThreads and maxBatches and releases connection if a batch throws", async () => {
    let calls = 0;
    const cappedByBatches = await sweepLocalEvents("postgres://unused", 14, {
      batchSize: 10,
      maxBatches: 3,
      maxThreads: 50,
      connect: () => ({
        async tryAdvisoryLock() {
          return true;
        },
        async listCandidateThreads() {
          return ["t-huge"];
        },
        async sweepThreadBatch() {
          calls += 1;
          return { deleted: 10, materializedTimestamps: 0 };
        },
        async end() {},
      }),
    });
    expect(cappedByBatches).toEqual({
      deleted: 30,
      materializedTimestamps: 0,
      scannedThreads: 1,
      skippedThreads: 0,
    });
    expect(calls).toBe(3);

    const visited: string[] = [];
    const cappedByThreads = await sweepLocalEvents("postgres://unused", 14, {
      batchSize: 10,
      maxBatches: 50,
      maxThreads: 2,
      connect: () => ({
        async tryAdvisoryLock() {
          return true;
        },
        async listCandidateThreads({ limit }) {
          return ["t1", "t2", "t3"].slice(0, limit);
        },
        async sweepThreadBatch({ threadId }) {
          visited.push(threadId);
          return { deleted: 1, materializedTimestamps: 0 };
        },
        async end() {},
      }),
    });
    expect(visited).toEqual(["t1", "t2"]);
    expect(cappedByThreads.scannedThreads).toBe(2);

    let endedOnError = 0;
    await expect(
      sweepLocalEvents("postgres://unused", 14, {
        connect: () => ({
          async tryAdvisoryLock() {
            return true;
          },
          async listCandidateThreads() {
            return ["t-fail"];
          },
          async sweepThreadBatch() {
            throw new Error("disk full");
          },
          async end() {
            endedOnError += 1;
          },
        }),
      }),
    ).rejects.toThrow("disk full");
    expect(endedOnError).toBe(1);
  });

  test("startRetentionSweeps only runs local event pruning when localEventRetentionDays is explicitly enabled", async () => {
    // startRetentionSweeps 对首轮 timer 调用了 unref()；Bun 测试里需挂一个 ref'd 超时定时器撑住事件循环。
    const awaitUnrefTimer = <T>(
      promise: Promise<T>,
      label: string,
    ): Promise<T> =>
      new Promise<T>((resolve, reject) => {
        const guard = setTimeout(
          () => reject(new Error(`timed out waiting for ${label}`)),
          2_000,
        );
        promise.then(
          (value) => {
            clearTimeout(guard);
            resolve(value);
          },
          (error) => {
            clearTimeout(guard);
            reject(error);
          },
        );
      });

    // 1. 缺省 localEventRetentionDays（空 options、仅传 firstRunMs 或仅传 pageFrames）不得隐式启动本地事件清扫
    let omittedConnects = 0;
    const omittedEmpty = startRetentionSweeps("postgres://unused", undefined);
    omittedEmpty.stop();

    let purgedFrames = 0;
    let framePurgeDone: (() => void) | undefined;
    const framePurged = new Promise<void>((resolve) => {
      framePurgeDone = resolve;
    });
    const omittedWithPageFrames = startRetentionSweeps(
      "postgres://unused",
      undefined,
      {
        async save() {},
        async purge() {
          purgedFrames += 1;
          framePurgeDone?.();
          return 0;
        },
      } as unknown as Parameters<typeof startRetentionSweeps>[2],
      {
        firstRunMs: 5,
        intervalMs: 60_000,
        localEventConnect: () => {
          omittedConnects += 1;
          throw new Error(
            "must not connect when localEventRetentionDays is omitted",
          );
        },
      },
    );
    try {
      await awaitUnrefTimer(framePurged, "omittedWithPageFrames");
      await new Promise((resolve) => setTimeout(resolve, 15));
    } finally {
      omittedWithPageFrames.stop();
    }
    expect(purgedFrames).toBeGreaterThanOrEqual(1);
    expect(omittedConnects).toBe(0);

    // 2. 显式传入 localEventRetentionDays: undefined 关闭清扫（即便 pageFrames 正常执行）
    let disabledConnects = 0;
    let disabledPurged = 0;
    let disabledDone: (() => void) | undefined;
    const disabledWait = new Promise<void>((resolve) => {
      disabledDone = resolve;
    });
    const disabled = startRetentionSweeps(
      "postgres://unused",
      undefined,
      {
        async save() {},
        async purge() {
          disabledPurged += 1;
          disabledDone?.();
          return 0;
        },
      } as unknown as Parameters<typeof startRetentionSweeps>[2],
      {
        firstRunMs: 5,
        intervalMs: 60_000,
        localEventRetentionDays: undefined,
        localEventRetentionKeepRuns: 2,
        localEventConnect: () => {
          disabledConnects += 1;
          throw new Error(
            "must not connect when localEventRetentionDays is undefined",
          );
        },
      },
    );
    try {
      await awaitUnrefTimer(disabledWait, "disabledWait");
      await new Promise((resolve) => setTimeout(resolve, 15));
    } finally {
      disabled.stop();
    }
    expect(disabledPurged).toBeGreaterThanOrEqual(1);
    expect(disabledConnects).toBe(0);

    // 3. 显式传入正整数时正常启动并透传 retentionDays 与 keepRuns
    const seenCalls: Array<{
      retentionDays: number;
      keepRuns: number;
    }> = [];
    let resolvedDone: (() => void) | undefined;
    const done = new Promise<void>((resolve) => {
      resolvedDone = resolve;
    });
    const enabled = startRetentionSweeps(
      "postgres://unused",
      undefined,
      undefined,
      {
        firstRunMs: 5,
        intervalMs: 60_000,
        localEventRetentionDays: 21,
        localEventRetentionKeepRuns: 4,
        localEventConnect: () => ({
          async tryAdvisoryLock() {
            return true;
          },
          async listCandidateThreads({ retentionDays, keepRuns }) {
            seenCalls.push({ retentionDays, keepRuns });
            return [];
          },
          async sweepThreadBatch() {
            return { deleted: 0, materializedTimestamps: 0 };
          },
          async end() {
            resolvedDone?.();
          },
        }),
      },
    );
    try {
      await awaitUnrefTimer(done, "enabled local event sweep");
    } finally {
      enabled.stop();
    }
    expect(seenCalls).toEqual([{ retentionDays: 21, keepRuns: 4 }]);
  });

  test("SQL implements FOR UPDATE SKIP LOCKED, 6 idle/tail guards, CB-160 materialization without updated_at mutation, keepRuns & lifecycle protection", async () => {
    const source = await readFile(
      new URL("../src/audit-retention.ts", import.meta.url),
      "utf8",
    );
    expect(source).toContain("pg_try_advisory_lock");
    expect(source).toContain("for update skip locked");
    expect(source).toContain("chisabot_local_runs");
    expect(source).toContain("('running', 'reserved', 'capacity_wait')");
    expect(source).toContain("chisabot_dsh_runs");
    expect(source).toContain(
      "('admitting', 'observing', 'projecting', 'waiting')",
    );
    expect(source).toContain("chisabot_conversation_commands");
    expect(source).toContain("('accepted', 'queued', 'dispatched')");
    expect(source).toMatch(/sequence > \$\{snapshotSeq\}::bigint/);
    expect(source).toContain("resolveAuthoritativeMessageTimestamps");
    expect(source).toMatch(/e\.sequence <= \$\{snapshotSeq\}::bigint/);
    expect(source).toContain(
      "not in ('RUN_STARTED', 'RUN_FINISHED', 'RUN_ERROR')",
    );
    // 具化写回 messages 时严禁更新 updated_at
    const updateBlock = source.match(
      /update chisabot_local_threads[\s\S]*?where id = \$\{threadId\}/,
    )?.[0];
    expect(updateBlock).toBeDefined();
    expect(updateBlock).not.toContain("updated_at");
  });
});

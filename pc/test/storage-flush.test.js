"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const {
  DEFAULT_FLUSH_INTERVAL_MS,
  createStorageFlushController,
} = require("../src/storage-flush");

function fakeSession() {
  const calls = [];
  const sessions = new Map();
  return {
    calls,
    failFor: new Set(),
    fromPartition(partition) {
      calls.push(partition);
      if (!sessions.has(partition)) {
        sessions.set(partition, {
          flushed: 0,
          flushStorageData: async () => {
            if (sessions.get(partition).fails) {
              throw new Error("disk gone");
            }
            sessions.get(partition).flushed += 1;
          },
        });
      }
      return sessions.get(partition);
    },
    get(partition) {
      return sessions.get(partition);
    },
  };
}

describe("storage flush controller", () => {
  it("flushes every resolved partition exactly once per tick", async () => {
    const session = fakeSession();
    const controller = createStorageFlushController({
      session,
      resolvePartitions: () => ["persist:chisabot", "persist:chisabot-p-x", "persist:chisabot"],
    });
    const result = await controller.flushNow();
    assert.equal(result.flushed, 2);
    assert.equal(session.get("persist:chisabot").flushed, 1);
    assert.equal(session.get("persist:chisabot-p-x").flushed, 1);
  });

  it("start schedules periodic flushes and stop ends them", async () => {
    const session = fakeSession();
    const scheduled = [];
    const cleared = [];
    const fakeTimer = { unref() {} };
    const controller = createStorageFlushController({
      session,
      resolvePartitions: () => ["persist:chisabot"],
      intervalMs: 5000,
      setIntervalFn: (fn, ms) => {
        scheduled.push({ fn, ms });
        return fakeTimer;
      },
      clearIntervalFn: (timer) => cleared.push(timer),
    });
    controller.start();
    assert.equal(controller.running, true);
    assert.equal(scheduled.length, 1);
    assert.equal(scheduled[0].ms, DEFAULT_FLUSH_INTERVAL_MS);
    await scheduled[0].fn();
    // flushNow is async: allow the promise to settle
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(session.get("persist:chisabot").flushed >= 1, true);
    controller.stop();
    assert.equal(controller.running, false);
    assert.deepEqual(cleared, [fakeTimer]);
  });

  it("a failing partition does not block the others and notes diagnostics throttled", async () => {
    const session = fakeSession();
    const notes = [];
    const controller = createStorageFlushController({
      session,
      resolvePartitions: () => ["bad", "good"],
      diagnosticsLog: { record: (entry) => notes.push(entry) },
    });
    session.fromPartition("bad").fails = true;
    const first = await controller.flushNow();
    assert.equal(first.flushed, 1);
    assert.equal(session.get("good").flushed, 1);
    assert.equal(notes.length, 1);
    assert.equal(notes[0].event, "storage_flush_failed");
    // second immediate failure is throttled
    await controller.flushNow();
    assert.equal(notes.length, 1);
  });

  it("concurrent ticks coalesce instead of overlapping flushes", async () => {
    const session = fakeSession();
    const controller = createStorageFlushController({
      session,
      resolvePartitions: () => ["persist:chisabot"],
    });
    const [first, second] = await Promise.all([
      controller.flushNow(),
      controller.flushNow(),
    ]);
    assert.equal(first.flushed + second.flushed >= 1, true);
    assert.equal(
      first.skipped === true || second.skipped === true || (first.flushed === 1 && second.flushed === 0) || (first.flushed === 0 || second.flushed === 0),
      true,
    );
  });

  it("tolerates resolvePartitions throwing and empty partition lists", async () => {
    const session = fakeSession();
    const controller = createStorageFlushController({
      session,
      resolvePartitions: () => {
        throw new Error("config broke");
      },
    });
    const result = await controller.flushNow();
    assert.equal(result.flushed, 0);
    const empty = createStorageFlushController({
      session,
      resolvePartitions: () => [],
    });
    assert.equal((await empty.flushNow()).flushed, 0);
  });
});

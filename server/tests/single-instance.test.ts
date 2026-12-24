import { describe, expect, test } from "bun:test";
import {
  acquireSingleInstanceLease,
  readSingleInstanceMode,
} from "../src/ops/single-instance";

describe("single-instance guard", () => {
  test("mode parsing defaults to warn and accepts off/reject", () => {
    expect(readSingleInstanceMode({})).toBe("warn");
    expect(readSingleInstanceMode({ CHISABOT_SINGLE_INSTANCE_GUARD: "off" })).toBe(
      "off",
    );
    expect(
      readSingleInstanceMode({ CHISABOT_SINGLE_INSTANCE_GUARD: "reject" }),
    ).toBe("reject");
    expect(
      readSingleInstanceMode({ CHISABOT_SINGLE_INSTANCE_GUARD: "strict" }),
    ).toBe("reject");
  });

  test("off skips the lock probe", async () => {
    let called = false;
    const lease = await acquireSingleInstanceLease({
      databaseUrl: "postgres://unused",
      mode: "off",
      tryLock: async () => {
        called = true;
        return { acquired: false, release: async () => {} };
      },
    });
    expect(called).toBe(false);
    expect(lease.acquired).toBe(true);
    await lease.release();
  });

  test("acquired lock returns a releasable lease", async () => {
    let released = false;
    const lease = await acquireSingleInstanceLease({
      databaseUrl: "postgres://unused",
      mode: "warn",
      tryLock: async () => ({
        acquired: true,
        release: async () => {
          released = true;
        },
      }),
    });
    expect(lease.acquired).toBe(true);
    await lease.release();
    expect(released).toBe(true);
  });

  test("conflict in warn mode logs a structured warning and keeps serving", async () => {
    const logs: string[] = [];
    let released = false;
    const lease = await acquireSingleInstanceLease({
      databaseUrl: "postgres://unused",
      mode: "warn",
      log: (line) => logs.push(line),
      tryLock: async () => ({
        acquired: false,
        release: async () => {
          released = true;
        },
      }),
    });
    expect(lease.acquired).toBe(false);
    expect(logs).toHaveLength(1);
    expect(JSON.parse(logs[0] ?? "{}")).toMatchObject({
      type: "single-instance-conflict",
      mode: "warn",
    });
    expect(logs[0]).toContain("Single-instance is the only supported topology");
    await lease.release();
    expect(released).toBe(true);
  });

  test("conflict in reject mode refuses to start and releases the probe", async () => {
    let released = false;
    await expect(
      acquireSingleInstanceLease({
        databaseUrl: "postgres://unused",
        mode: "reject",
        tryLock: async () => ({
          acquired: false,
          release: async () => {
            released = true;
          },
        }),
      }),
    ).rejects.toThrow("Single-instance is the only supported topology");
    expect(released).toBe(true);
  });

  test("probe failure logs and continues instead of blocking startup", async () => {
    const logs: string[] = [];
    const lease = await acquireSingleInstanceLease({
      databaseUrl: "postgres://unused",
      mode: "reject",
      log: (line) => logs.push(line),
      tryLock: async () => {
        throw new Error("connection refused");
      },
    });
    expect(lease.acquired).toBe(true);
    expect(JSON.parse(logs[0] ?? "{}")).toMatchObject({
      type: "single-instance-check-failed",
    });
  });
});

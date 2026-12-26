import { describe, expect, test } from "bun:test";
import {
  DEFAULT_TEST_LANE_BYTES,
  memoryAwareConcurrency,
  parseConcurrencyOverride,
  readMemAvailableBytes,
} from "./lib/memory-aware-concurrency";
import { bunTestParallelArgs } from "./lib/test-batching";

const GiB = 1024 * 1024 * 1024;

describe("memory-aware test concurrency (DS-Bot #4757 借鉴)", () => {
  test("小内存机器退回串行（1 lane）", () => {
    // 1.5 GiB 可用、4 核：按 1 GiB/lane 只能开 1 条
    expect(
      memoryAwareConcurrency({ availableBytes: 1.5 * GiB, cpuCount: 4 }),
    ).toBe(1);
    // 0.5 GiB 可用：更低，仍夹在下限 1
    expect(
      memoryAwareConcurrency({ availableBytes: 0.5 * GiB, cpuCount: 4 }),
    ).toBe(1);
  });

  test("大内存机器按 CPU 与上限夹取", () => {
    // 16 GiB 可用、4 核：受 CPU 限制为 4
    expect(
      memoryAwareConcurrency({ availableBytes: 16 * GiB, cpuCount: 4 }),
    ).toBe(4);
    // 64 GiB 可用、32 核：受默认上限 8 限制
    expect(
      memoryAwareConcurrency({ availableBytes: 64 * GiB, cpuCount: 32 }),
    ).toBe(8);
    // 6 GiB 可用、8 核：受内存限制为 6
    expect(
      memoryAwareConcurrency({ availableBytes: 6 * GiB, cpuCount: 8 }),
    ).toBe(6);
  });

  test("perLaneBytes 可配置", () => {
    expect(
      memoryAwareConcurrency({
        availableBytes: 4 * GiB,
        cpuCount: 8,
        perLaneBytes: 512 * 1024 * 1024,
      }),
    ).toBe(8);
  });

  test("override 优先于内存推算并夹在 [min, max]", () => {
    expect(
      memoryAwareConcurrency({
        availableBytes: 64 * GiB,
        cpuCount: 32,
        override: 2,
      }),
    ).toBe(2);
    expect(
      memoryAwareConcurrency({
        availableBytes: 1 * GiB,
        cpuCount: 2,
        override: 99,
      }),
    ).toBe(8);
  });

  test("parseConcurrencyOverride 只接受正整数", () => {
    expect(parseConcurrencyOverride("4")).toBe(4);
    expect(parseConcurrencyOverride("1")).toBe(1);
    expect(parseConcurrencyOverride("0")).toBeUndefined();
    expect(parseConcurrencyOverride("-2")).toBeUndefined();
    expect(parseConcurrencyOverride("abc")).toBeUndefined();
    expect(parseConcurrencyOverride("")).toBeUndefined();
    expect(parseConcurrencyOverride(undefined)).toBeUndefined();
  });

  test("bunTestParallelArgs: 1 lane 不加并行参数，>=2 加 --parallel=N", () => {
    expect(bunTestParallelArgs(1)).toEqual({ concurrency: 1, args: [] });
    expect(bunTestParallelArgs(3)).toEqual({
      concurrency: 3,
      args: ["--parallel=3"],
    });
  });

  test("readMemAvailableBytes 解析 MemAvailable 并容忍缺失文件", () => {
    const probe = readMemAvailableBytes();
    if (probe !== null) {
      // 本机（Linux）必须读到正值
      expect(probe).toBeGreaterThan(0);
    }
    expect(readMemAvailableBytes("/nonexistent/meminfo")).toBeNull();
  });

  test("当前机器实测：可用内存与 CPU 推算出的并发度在合理区间", () => {
    const lanes = memoryAwareConcurrency();
    expect(lanes).toBeGreaterThanOrEqual(1);
    expect(lanes).toBeLessThanOrEqual(8);
    console.log(
      `[probe] host lanes=${lanes}, laneBytes=${DEFAULT_TEST_LANE_BYTES}`,
    );
  });
});

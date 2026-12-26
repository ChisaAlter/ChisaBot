/**
 * 内存感知并发度计算（DS-Bot Compute Wins #4757 借鉴）。
 * 测试并行度按当前可用内存调整，避免小内存机器在并行跑测试时 OOM：
 * 每个并行槽位预留 `perLaneBytes`，并发度 = 可用内存 / 槽位需求，夹在 `[min, max]` 之间，
 * 同时不超过 CPU 并行度。可用 `CHISABOT_TEST_CONCURRENCY` 显式覆盖（CI 或人工调优），
 * 传 1 即退回完全串行。
 */
import { readFileSync } from "node:fs";
import os from "node:os";

export type MemoryAwareConcurrencyOptions = {
  /** 可用内存（字节）。默认读 `/proc/meminfo` 的 MemAvailable，回落到 `os.freemem()`。 */
  availableBytes?: number;
  /** CPU 并行度上限。默认 `os.availableParallelism()`。 */
  cpuCount?: number;
  /** 每个并行测试进程预计占用（字节）。默认 1 GiB。 */
  perLaneBytes?: number;
  /** 并发下限。默认 1。 */
  min?: number;
  /** 并发上限。默认 8。 */
  max?: number;
  /** 显式覆盖（环境变量 `CHISABOT_TEST_CONCURRENCY` 的解析结果）；给出时优先于内存推算。 */
  override?: number;
};

export const DEFAULT_TEST_LANE_BYTES = 1024 * 1024 * 1024;
export const DEFAULT_MAX_CONCURRENCY = 8;
export const TEST_CONCURRENCY_ENV = "CHISABOT_TEST_CONCURRENCY";

function clampInteger(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

/** 读取 Linux `/proc/meminfo` 的 MemAvailable（kibibytes -> bytes），失败返回 null。 */
export function readMemAvailableBytes(
  meminfoPath = "/proc/meminfo",
): number | null {
  try {
    // 同步读小文件（< 4 KiB），开销可忽略；非 Linux 平台直接走回落。
    const text = readFileSync(meminfoPath, "utf8");
    const match = text.match(/^MemAvailable:\s+(\d+)\s*kB/m);
    if (!match) return null;
    return Number(match[1]) * 1024;
  } catch {
    return null;
  }
}

/** 解析 `CHISABOT_TEST_CONCURRENCY`：正整数生效，其他值视为未设置。 */
export function parseConcurrencyOverride(
  raw: string | undefined,
): number | undefined {
  if (!raw) return undefined;
  const parsed = Number(raw.trim());
  if (!Number.isFinite(parsed) || parsed < 1) return undefined;
  return Math.floor(parsed);
}

/**
 * 计算内存感知并发度。
 * 说明：推算基于「当前」可用内存，是对未来几十秒的启发式估计——目标不是精确，
 * 而是避免在 1–2 GiB 小内存机器上同时拉起 8 个 bun test 进程把机器打死。
 */
export function memoryAwareConcurrency(
  options: MemoryAwareConcurrencyOptions = {},
): number {
  const min = options.min ?? 1;
  const max = options.max ?? DEFAULT_MAX_CONCURRENCY;
  if (options.override !== undefined) {
    return clampInteger(options.override, min, max);
  }
  const cpuCount = Math.max(
    1,
    options.cpuCount ?? os.availableParallelism?.() ?? 1,
  );
  const perLane = options.perLaneBytes ?? DEFAULT_TEST_LANE_BYTES;
  const available =
    options.availableBytes ?? readMemAvailableBytes() ?? os.freemem();
  if (!available || available <= 0 || perLane <= 0) return min;
  const byMemory = Math.floor(available / perLane);
  return clampInteger(Math.min(byMemory, cpuCount, max), min, max);
}

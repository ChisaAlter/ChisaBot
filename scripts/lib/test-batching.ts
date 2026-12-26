/**
 * 内存感知的测试并行度（DS-Bot Compute Wins #4757 借鉴）。
 * bun 1.4+ 原生支持 `bun test --parallel=N`（N 个 worker 进程并行跑测试文件，
 * 默认等于 CPU 核数）。小内存机器上默认并发会把机器打死：每个 worker 都是
 * 完整 bun 进程加测试内 PGlite/模型替身，峰值内存动辄数百 MiB。
 * 这里把 `--parallel` 的值改为按当前可用内存推算，可用
 * `CHISABOT_TEST_CONCURRENCY` 显式覆盖（传 1 退回逐文件串行模型）。
 */
import {
  memoryAwareConcurrency,
  parseConcurrencyOverride,
  TEST_CONCURRENCY_ENV,
} from "./memory-aware-concurrency";

/** 当前进程环境下应使用的测试并行度（含 `CHISABOT_TEST_CONCURRENCY` 覆盖）。 */
export function resolveTestConcurrency(): number {
  return memoryAwareConcurrency({
    override: parseConcurrencyOverride(process.env[TEST_CONCURRENCY_ENV]),
  });
}

export type BunTestParallelArgs = {
  concurrency: number;
  args: string[];
};

/**
 * 组装 `bun test` 的并行参数：
 * - concurrency >= 2：追加 `--parallel=N`，由 bun 的 worker 池并行执行文件；
 * - concurrency === 1：不追加任何并行参数，行为与旧版完全一致（单进程串行）。
 */
export function bunTestParallelArgs(concurrency: number): BunTestParallelArgs {
  const lanes = Math.max(1, Math.floor(concurrency));
  return {
    concurrency: lanes,
    args: lanes >= 2 ? [`--parallel=${lanes}`] : [],
  };
}

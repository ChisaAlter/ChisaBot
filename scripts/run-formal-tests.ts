import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import {
  bunTestParallelArgs,
  resolveTestConcurrency,
} from "./lib/test-batching";

const ROOT = path.resolve(import.meta.dir, "..");
const TESTS_DIR = path.join(ROOT, "server", "tests");

if (!existsSync(TESTS_DIR)) {
  console.error("Formal tests directory not found: server/tests");
  process.exit(1);
}

const files = readdirSync(TESTS_DIR)
  .filter((name) => name.startsWith("formal-") && name.endsWith(".test.ts"))
  .sort()
  .map((name) => path.join("server", "tests", name));

if (files.length === 0) {
  console.error("No formal state-machine test files found under server/tests/formal-*.test.ts");
  process.exit(1);
}

const concurrency = resolveTestConcurrency();
const parallel = bunTestParallelArgs(concurrency);
console.log(
  `[test:formal] memory-aware parallelism: ${parallel.concurrency} lane(s)` +
    (parallel.args.length > 0
      ? ` (bun test ${parallel.args.join(" ")})`
      : " (serial; low memory or CHISABOT_TEST_CONCURRENCY=1)"),
);

const failed: string[] = [];
if (parallel.args.length > 0) {
  // 并行档：单次 `bun test --parallel=N` 跑全部 formal 套件（worker 进程隔离，
  // 每个文件仍是独立全局）。失败时逐文件重跑归因，保持与串行档相同的报告形态。
  const result = Bun.spawnSync(
    ["bun", "test", ...parallel.args, ...files],
    {
      cwd: ROOT,
      stdio: ["inherit", "inherit", "inherit"],
    },
  );
  if (result.exitCode !== 0) {
    for (const file of files) {
      const single = Bun.spawnSync(["bun", "test", file], {
        cwd: ROOT,
        stdio: ["inherit", "inherit", "inherit"],
      });
      if (single.exitCode !== 0) {
        failed.push(file);
      }
    }
  }
} else {
  // 串行档：逐文件运行（低内存机器上最稳；也与本脚本的历史行为一致）。
  for (const file of files) {
    console.log(`\n==> Running ${file}`);
    const result = Bun.spawnSync(["bun", "test", file], {
      cwd: ROOT,
      stdio: ["inherit", "inherit", "inherit"],
    });
    if (result.exitCode !== 0) {
      failed.push(file);
    }
  }
}

console.log(
  `\nFormal verification summary: ${files.length - failed.length}/${files.length} suites passed.`,
);
if (failed.length > 0) {
  console.error(`Failed suites: ${failed.join(", ")}`);
  process.exit(1);
}

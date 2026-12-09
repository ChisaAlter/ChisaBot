import { spawnSync } from "node:child_process";

const BIOME_BATCH_SIZE = 100;

export function parseNullSeparatedFiles(raw: string): string[] {
  return raw
    .split("\0")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

function execBunOrExit(args: readonly string[], cwd: string): void {
  const res = spawnSync(process.execPath, args, {
    cwd,
    stdio: "inherit",
  });
  if (res.error) {
    throw res.error;
  }
  if (res.status !== 0) {
    process.exit(res.status ?? 1);
  }
}

/**
 * 跨平台 Git pre-commit 检查：
 * 1. 对暂存文件（ACMR）运行 `bun x biome check --formatter-enabled=false --error-on-warnings`（与 CI lint 口径一致）；
 * 2. 运行 AST 架构门禁 `bun run check:arch`。
 */
export function runPreCommitCheck(cwd = process.cwd()): void {
  const topRes = spawnSync("git", ["rev-parse", "--show-toplevel"], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  const repoRoot =
    topRes.status === 0 && topRes.stdout.trim() ? topRes.stdout.trim() : cwd;

  const diffRes = spawnSync(
    "git",
    ["diff", "--cached", "--name-only", "--diff-filter=ACMR", "-z"],
    {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  if (diffRes.error || diffRes.status !== 0) {
    throw new Error(
      `Failed to read staged files: ${diffRes.stderr?.trim() || diffRes.error?.message || "unknown error"}`,
    );
  }

  const staged = parseNullSeparatedFiles(diffRes.stdout ?? "");
  for (let i = 0; i < staged.length; i += BIOME_BATCH_SIZE) {
    const batch = staged.slice(i, i + BIOME_BATCH_SIZE);
    execBunOrExit(
      [
        "x",
        "biome",
        "check",
        "--formatter-enabled=false",
        "--error-on-warnings",
        "--files-ignore-unknown=true",
        "--no-errors-on-unmatched",
        "--",
        ...batch,
      ],
      repoRoot,
    );
  }

  execBunOrExit(["run", "check:arch"], repoRoot);
}

if (import.meta.main) {
  runPreCommitCheck();
}

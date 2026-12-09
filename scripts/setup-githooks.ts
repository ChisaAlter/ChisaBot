import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";

export type SetupGitHooksOptions = {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
};

export type SetupGitHooksResult =
  | { status: "skipped-ci" | "not-git-repo" | "missing-hooks" | "already-configured"; existingPath?: string }
  | { status: "configured"; hooksPath: ".githooks" };

function runGit(cwd: string, args: readonly string[], env: NodeJS.ProcessEnv) {
  return spawnSync("git", args, {
    cwd,
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

/**
 * 跨平台配置 Git 原生钩子目录（`core.hooksPath = .githooks`）：
 * - 在 CI 环境、非 Git 工作树或缺少 `.githooks` 目录时静默跳过；
 * - 仅当仓库及用户尚未配置 `core.hooksPath` 时写入 `.githooks`，绝不覆盖自定义配置。
 */
export function configureGitHooksIfUnset(
  options: SetupGitHooksOptions = {},
): SetupGitHooksResult {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  if (env.CI && env.CI !== "0" && env.CI.toLowerCase() !== "false") {
    return { status: "skipped-ci" };
  }

  const probeTree = runGit(cwd, ["rev-parse", "--is-inside-work-tree"], env);
  if (probeTree.error || probeTree.status !== 0 || probeTree.stdout.trim() !== "true") {
    return { status: "not-git-repo" };
  }

  const topRes = runGit(cwd, ["rev-parse", "--show-toplevel"], env);
  const repoRoot = topRes.status === 0 && topRes.stdout.trim() ? topRes.stdout.trim() : cwd;
  if (!existsSync(path.join(repoRoot, ".githooks", "pre-commit"))) {
    return { status: "missing-hooks" };
  }

  const existing = runGit(repoRoot, ["config", "--get", "core.hooksPath"], env);
  const existingPath = existing.status === 0 ? existing.stdout.trim() : "";
  if (existingPath) {
    return { status: "already-configured", existingPath };
  }

  const setRes = runGit(repoRoot, ["config", "--local", "core.hooksPath", ".githooks"], env);
  if (setRes.error || setRes.status !== 0) {
    throw new Error(
      `Failed to set git core.hooksPath: ${setRes.stderr?.trim() || setRes.error?.message || "unknown error"}`,
    );
  }
  return { status: "configured", hooksPath: ".githooks" };
}

if (import.meta.main) {
  configureGitHooksIfUnset();
}

import path from "node:path";

export type GitResult = {
  status: number;
  stdout: string;
  stderr: string;
};

export type ChangedFilesOptions = {
  base?: string;
  includeUntracked?: boolean;
};

const GLOBAL_TEST_TRIGGERS = new Set([
  "package.json",
  "bun.lock",
  "bunfig.toml",
  "tsconfig.base.json",
  "tsconfig.tooling.json",
  "biome.json",
  "biome.jsonc",
  "app/package.json",
  "app/tsconfig.json",
  "app/tests/preload-dom.ts",
  "server/package.json",
  "server/tsconfig.json",
  "agent-computer/package.json",
  "agent-computer/tsconfig.json",
  "browser-extension/package.json",
  "browser-extension/tsconfig.json",
  "pc/package.json",
  "runtime/dsh/package.json",
  "runtime/dsh/package-lock.json",
]);

const GLOBAL_LINT_TRIGGERS = new Set([
  "biome.json",
  "biome.jsonc",
  "package.json",
  "bun.lock",
  "bunfig.toml",
  "tsconfig.base.json",
  "tsconfig.tooling.json",
  "app/tsconfig.json",
  "server/tsconfig.json",
  "agent-computer/tsconfig.json",
  "browser-extension/tsconfig.json",
]);

export function runGit(root: string, args: readonly string[]): GitResult {
  const proc = Bun.spawnSync(["git", ...args], {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    status: proc.exitCode ?? 1,
    stdout: proc.stdout.toString(),
    stderr: proc.stderr.toString(),
  };
}

export function resolveBaseRef(root: string, explicit?: string): string {
  if (explicit) return explicit;
  for (const ref of ["origin/main", "main"]) {
    if (runGit(root, ["rev-parse", "--verify", "--quiet", ref]).status === 0) {
      return ref;
    }
  }
  return "HEAD";
}

export function normalizeRepoPath(root: string, input: string): string {
  const relative = path.isAbsolute(input) ? path.relative(root, input) : input;
  return relative.split(path.sep).join("/").replace(/^\.\//, "");
}

export function getChangedFiles(
  root: string,
  options: ChangedFilesOptions = {},
): string[] {
  const base = resolveBaseRef(root, options.base);
  const diff = runGit(root, [
    "diff",
    "--name-only",
    "--diff-filter=ACMR",
    base,
  ]);
  if (diff.status !== 0) {
    throw new Error(
      `git diff against ${base} failed: ${diff.stderr.trim() || "unknown error"}`,
    );
  }
  const files = new Set<string>();
  for (const line of diff.stdout.split("\n")) {
    const trimmed = line.trim();
    if (trimmed) files.add(trimmed);
  }
  if (options.includeUntracked !== false) {
    const untracked = runGit(root, [
      "ls-files",
      "--others",
      "--exclude-standard",
    ]);
    if (untracked.status === 0) {
      for (const line of untracked.stdout.split("\n")) {
        const trimmed = line.trim();
        if (trimmed) files.add(trimmed);
      }
    }
  }
  return [...files].sort();
}

export function isGlobalTestTrigger(rel: string): boolean {
  return GLOBAL_TEST_TRIGGERS.has(rel);
}

export function isGlobalLintTrigger(rel: string): boolean {
  return GLOBAL_LINT_TRIGGERS.has(rel);
}

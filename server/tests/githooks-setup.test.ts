import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseNullSeparatedFiles } from "../../scripts/pre-commit";
import { configureGitHooksIfUnset } from "../../scripts/setup-githooks";

const createdDirs: string[] = [];

function makeTempRepo(): { repoDir: string; env: NodeJS.ProcessEnv } {
  const base = mkdtempSync(join(tmpdir(), "chisabot-githooks-test-"));
  createdDirs.push(base);
  const repoDir = join(base, "repo");
  const globalCfg = join(base, "empty.gitconfig");
  mkdirSync(repoDir, { recursive: true });
  writeFileSync(globalCfg, "", "utf8");

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    CI: "",
    GIT_CONFIG_GLOBAL: globalCfg,
    GIT_CONFIG_SYSTEM: globalCfg,
  };
  const init = spawnSync("git", ["init"], { cwd: repoDir, env, encoding: "utf8" });
  expect(init.status).toBe(0);
  mkdirSync(join(repoDir, ".githooks"), { recursive: true });
  writeFileSync(join(repoDir, ".githooks", "pre-commit"), "#!/usr/bin/env sh\nexit 0\n", "utf8");
  return { repoDir, env };
}

afterAll(() => {
  for (const dir of createdDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("cross-platform native git hooks setup", () => {
  test("sets core.hooksPath to .githooks only when unset and preserves custom hooksPath", () => {
    const { repoDir, env } = makeTempRepo();

    // 1. Skips in CI
    const ciResult = configureGitHooksIfUnset({
      cwd: repoDir,
      env: { ...env, CI: "true" },
    });
    expect(ciResult.status).toBe("skipped-ci");

    // 2. Configures .githooks when unset
    const first = configureGitHooksIfUnset({ cwd: repoDir, env });
    expect(first).toEqual({ status: "configured", hooksPath: ".githooks" });

    // 3. Leaves existing configuration untouched
    const second = configureGitHooksIfUnset({ cwd: repoDir, env });
    expect(second).toEqual({
      status: "already-configured",
      existingPath: ".githooks",
    });

    // 4. Respects custom hooksPath without clobbering
    const setCustom = spawnSync("git", ["config", "--local", "core.hooksPath", ".custom-hooks"], {
      cwd: repoDir,
      env,
      encoding: "utf8",
    });
    expect(setCustom.status).toBe(0);
    const customRes = configureGitHooksIfUnset({ cwd: repoDir, env });
    expect(customRes).toEqual({
      status: "already-configured",
      existingPath: ".custom-hooks",
    });
  });

  test("handles non-git directory cleanly and parses null-separated staged paths", () => {
    const nonGit = mkdtempSync(join(tmpdir(), "chisabot-nongit-"));
    createdDirs.push(nonGit);
    const result = configureGitHooksIfUnset({
      cwd: nonGit,
      env: { ...process.env, CI: "" },
    });
    expect(result.status).toBe("not-git-repo");

    expect(
      parseNullSeparatedFiles("app/src/a b.ts\0server/src/中文.ts\0\0"),
    ).toEqual(["app/src/a b.ts", "server/src/中文.ts"]);
  });
});

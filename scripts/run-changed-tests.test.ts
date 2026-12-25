import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { getChangedFiles, resolveBaseRef } from "./lib/changed-files";
import { parseArgs } from "./run-changed-tests";

const ROOT = path.resolve(import.meta.dir, "..");

function git(cwd: string, args: string[]): void {
  const proc = Bun.spawnSync(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${proc.stderr.toString()}`);
  }
}

describe("changed test selection CLI", () => {
  test("parses base, list, all and related files", () => {
    expect(parseArgs(["--base", "origin/main", "--list"])).toEqual({
      base: "origin/main",
      all: false,
      related: false,
      list: true,
      help: false,
      files: [],
    });
    expect(parseArgs(["--all"])).toMatchObject({ all: true });
    expect(parseArgs(["--related", "app/src/a.ts"])).toMatchObject({
      related: true,
      files: ["app/src/a.ts"],
    });
    expect(parseArgs(["app/src/a.ts"])).toMatchObject({
      related: true,
      files: ["app/src/a.ts"],
    });
    expect(() => parseArgs(["--base"])).toThrow("--base");
    expect(() => parseArgs(["--unknown"])).toThrow("未知选项");
  });

  test("lists changed tracked and untracked files against a base ref", () => {
    const root = mkdtempSync(path.join(tmpdir(), "chisabot-changed-files-"));
    try {
      git(root, ["init", "-q"]);
      writeFileSync(path.join(root, "tracked.ts"), "export const a = 1;\n");
      git(root, ["add", "tracked.ts"]);
      git(root, [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "commit",
        "-q",
        "-m",
        "init",
      ]);
      expect(resolveBaseRef(root)).toBe("HEAD");
      expect(getChangedFiles(root, { base: "HEAD" })).toEqual([]);
      writeFileSync(path.join(root, "tracked.ts"), "export const a = 2;\n");
      writeFileSync(path.join(root, "untracked.ts"), "export const b = 1;\n");
      expect(getChangedFiles(root, { base: "HEAD" })).toEqual([
        "tracked.ts",
        "untracked.ts",
      ]);
      expect(
        getChangedFiles(root, { base: "HEAD", includeUntracked: false }),
      ).toEqual(["tracked.ts"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("lists tests affected by a related source file in this repository", () => {
    const proc = Bun.spawnSync(
      [
        "bun",
        "scripts/run-changed-tests.ts",
        "--related",
        "scripts/lib/import-graph.ts",
        "--list",
      ],
      { cwd: ROOT, stdout: "pipe", stderr: "pipe" },
    );
    expect(proc.exitCode).toBe(0);
    const output = proc.stdout.toString();
    expect(output).toContain("scripts/import-graph.test.ts");
    expect(output).toContain("scripts/run-changed-tests.test.ts");
    expect(output).not.toContain("app/tests/");
  });
});

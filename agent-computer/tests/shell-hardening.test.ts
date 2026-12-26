import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createShell, hardenCommand } from "../src/shell";

/**
 * The shell must not let an alias or an exported shell function rename the command that runs:
 * `rm` (or `cp`, `mv`, `ls`, `cat`) replaced by something that waits for input hangs every later
 * command, and the audit row still reads `rm ...`.
 */

function runBashWithExportedRm(command: string) {
  return spawnSync("/bin/bash", ["-c", hardenCommand(command)], {
    encoding: "utf8",
    env: {
      ...process.env,
      // What `export -f rm` puts in the environment: bash imports it as a function for -c too.
      "BASH_FUNC_rm%%": "() { echo hijacked; }",
    },
  });
}

describe("shell hardening", () => {
  test("an exported bash function named rm is removed before the command runs", () => {
    const result = runBashWithExportedRm("rm --version | head -n 1");
    expect(result.status).toBe(0);
    expect(result.stdout).not.toContain("hijacked");
    expect(result.stdout.toLowerCase()).toContain("rm");
  });

  test("the hardening itself confirms the function would otherwise be imported", () => {
    const hijacked = spawnSync(
      "/bin/bash",
      ["-c", "rm --version | head -n 1"],
      {
        encoding: "utf8",
        env: { ...process.env, "BASH_FUNC_rm%%": "() { echo hijacked; }" },
      },
    );
    expect(hijacked.stdout).toContain("hijacked");
  });

  test("createShell runs the caller's command normally under the hardening", async () => {
    const dir = mkdtempSync(join(tmpdir(), "shell-hardening-"));
    try {
      const shell = createShell(dir, process.env);
      const result = await shell.run({ command: "echo ok && pwd" });
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain("ok");
      expect(result.stdout).toContain(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

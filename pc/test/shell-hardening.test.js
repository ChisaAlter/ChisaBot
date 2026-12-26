"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");

const {
  createCodeOps,
  POSIX_SHELL_HARDENING,
} = require("../src/agent/code-ops");

/** 与 bash 的 `export -f` 写入环境变量的形式一致。 */
const HIJACK_ENV = {
  "BASH_FUNC_rm%%": "() { echo hijacked; }",
};

describe("posix shell hardening", () => {
  it("removes an exported bash function named rm before running the command", () => {
    const run = spawnSync(
      "bash",
      ["-c", `${POSIX_SHELL_HARDENING}\nrm --version | head -n 1`],
      { encoding: "utf8", env: { ...process.env, ...HIJACK_ENV } },
    );
    assert.equal(run.status, 0);
    assert.ok(!run.stdout.includes("hijacked"), run.stdout);
  });

  it("without the hardening the exported function would shadow rm", () => {
    const run = spawnSync("bash", ["-c", "rm --version | head -n 1"], {
      encoding: "utf8",
      env: { ...process.env, ...HIJACK_ENV },
    });
    assert.ok(run.stdout.includes("hijacked"), run.stdout);
  });

  it("device shell op runs a real command with hardening in place", async () => {
    const ops = createCodeOps();
    const previous = process.env["BASH_FUNC_rm%%"];
    process.env["BASH_FUNC_rm%%"] = HIJACK_ENV["BASH_FUNC_rm%%"];
    try {
      const result = await ops.table.shell(
        { command: "rm --version | head -n 1" },
        { fullAccess: true, allowedRoots: [] },
      );
      assert.equal(result.exitCode, 0);
      assert.ok(!String(result.stdout).includes("hijacked"), result.stdout);
    } finally {
      if (previous === undefined) delete process.env["BASH_FUNC_rm%%"];
      else process.env["BASH_FUNC_rm%%"] = previous;
    }
  });
});

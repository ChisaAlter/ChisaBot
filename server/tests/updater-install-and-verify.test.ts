import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import path from "node:path";

const REPO_ROOT = path.resolve(import.meta.dir, "..", "..");
const SCRIPT = path.join(
  REPO_ROOT,
  "deploy",
  "updater",
  "tests",
  "install-updater.sh",
);

describe("deploy/updater install and verification scripts", () => {
  test.skipIf(process.platform === "win32")(
    "install-updater.sh detects stale verification scripts and update.sh fails closed",
    () => {
      const result = spawnSync("bash", [SCRIPT], {
        cwd: REPO_ROOT,
        encoding: "utf8",
      });
      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
      expect(result.stdout).toContain(
        "PASS install-updater and verification fail-closed",
      );
    },
    30000,
  );
});

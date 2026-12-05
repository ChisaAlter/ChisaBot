#!/usr/bin/env bun
/**
 * Dynamically discovers and executes every `formal-*.test.ts` state-machine verification suite
 * across `server/tests/` and `app/tests/` so new formal proofs cannot drift out of CI.
 */
import { Glob } from "bun";

const files = [
  ...new Glob("server/tests/formal-*.test.ts").scanSync("."),
  ...new Glob("app/tests/formal-*.test.ts").scanSync("."),
]
  .map((f) => f.replaceAll("\\", "/"))
  .filter((f) => f !== "server/tests/formal-verification-guards.test.ts")
  .sort();

if (files.length === 0) {
  console.error("run-formal-tests: no formal-*.test.ts files discovered.");
  process.exit(1);
}

console.log(`▸ Running ${files.length} formal verification suites:\n  ${files.join("\n  ")}`);
const child = Bun.spawn([process.execPath, "test", ...files], {
  env: process.env,
  stdin: "inherit",
  stdout: "inherit",
  stderr: "inherit",
});
process.exit((await child.exited) ?? 1);

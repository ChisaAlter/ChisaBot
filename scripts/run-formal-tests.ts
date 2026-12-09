import { existsSync, readdirSync } from "node:fs";
import path from "node:path";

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
  console.error(
    "No formal state-machine test files found under server/tests/formal-*.test.ts",
  );
  process.exit(1);
}

const failed: string[] = [];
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

console.log(
  `\nFormal verification summary: ${files.length - failed.length}/${files.length} suites passed.`,
);
if (failed.length > 0) {
  console.error(`Failed suites: ${failed.join(", ")}`);
  process.exit(1);
}
